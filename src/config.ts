// Kronik's config and state. Both live outside Herdr's plugin dirs, since the
// kronik command also runs in agents' tabs, where those aren't set.
//
// $XDG_CONFIG_HOME/kronik/config.json:
//
//   {
//     "sandbox": { "allow": ["ssh"], "ref_dirs": ["~/bin"] },
//     "workspaces": {
//       "Converse": { "room": "converse@conference.example.org", "sandbox": { "rw_dirs": ["~/src/xmpp"] } },
//       "Webshop": { "room": "webshop@conference.example.org", "launcher": "~/bin/webshop.sh", "max_agents": 20 }
//     },
//     "names": ["bender", "gizmo"]
//   }
//
// A workspace is listed by its Herdr label. Kronik does nothing in workspaces
// that aren't listed. Kronik pins each workspace's Herdr id to its entry the
// first time it sees it (in $XDG_STATE_HOME/kronik/workspaces/), so
// renaming the workspace in Herdr afterwards keeps the entry.
//
// room is where the workspace's agents meet, and says which XMPP accounts are
// theirs: those in "bot" mode with that room first in their converse config's
// policy.rooms. No two workspaces may share one. An agent's name is its
// account's nick. See accounts.js for which pane has which account, and
// names.js for "names", which replaces Kronik's list of names.
//
// max_agents (10) is how many accounts a workspace may have before Kronik stops
// making one when none is free. It makes them as the user's converse account
// owner_account, which owns the room, and gets the invites to register them from
// invite_account, which must be on the agents' server. By default both are the
// user's one account (see new-accounts.js).
//
// sandbox.backend is what enforces it: "srt" (the default) or "bwrap".
//
// sandbox, at the top for every workspace and in a workspace for its own,
// says how `kronik sandbox` sets up that workspace's agents (see
// sandboxSettings). A workspace's lists add to the top one's; its
// project_root and env replace or add to the top one's. "sandbox": false
// turns it off for a workspace. A workspace with a sandbox starts its handed
// off agents with `kronik sandbox`, unless it has a launcher: a command of
// the user's that starts each agent (`<launcher> <harness> -- <args>`).

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as herdr from './herdr.js';
import { codeOf, isObject, isStringMap, isStrings, messageOf, type JsonObject } from './json.js';

/**
 * The config. What an entry or a sandbox block holds is checked where it is
 * used, so that a mistake in one doesn't stop Kronik in every workspace.
 */
export interface Config {
    workspaces: JsonObject;
    names?: unknown;
    sandbox?: unknown;
}

/** A configured workspace. */
export interface ConfiguredWorkspace {
    label: string;
    room: string | null;
}

/** What Kronik goes by in a workspace. */
export interface WorkspaceSettings extends ConfiguredWorkspace {
    /**
     * The command its handed off agents start under, as argv. Reading it throws
     * when the config's is malformed: taking that for none would start them
     * without a sandbox.
     */
    readonly launcher: string[] | null;
}

/** A Herdr workspace, as far as its config entry depends on it. */
type HerdrWorkspace = Pick<herdr.Workspace, 'workspace_id' | 'label'>;
type Live = readonly Pick<herdr.Workspace, 'workspace_id'>[];

const xdg = (name: string, fallback: string) => process.env[name] || join(homedir(), fallback);

export const configDir = (): string => process.env.KRONIK_CONFIG_DIR || join(xdg('XDG_CONFIG_HOME', '.config'), 'kronik');
export const stateDir = (): string => process.env.KRONIK_STATE_DIR || join(xdg('XDG_STATE_HOME', '.local/state'), 'kronik');

/**
 * Where the relay's sockets go, one directory per agent account:
 * /run/user/<uid>/kronik, from the user id rather than the environment, so
 * the relay and whoever starts an agent agree on it. Without that directory,
 * run/ in the state dir: that one depends on KRONIK_STATE_DIR or
 * XDG_STATE_HOME, so on such a system the relay and every agent launcher
 * must agree on those. KRONIK_RUNTIME_DIR overrides it, for tests.
 */
export function runtimeDir(): string {
    if (process.env.KRONIK_RUNTIME_DIR) return process.env.KRONIK_RUNTIME_DIR;
    const run = `/run/user/${process.getuid!()}`;
    return existsSync(run) ? join(run, 'kronik') : join(stateDir(), 'run');
}

/** The relay's socket for an agent account, which a launcher reaches by mounting its directory. */
export const socketPath = (account: string): string => join(runtimeDir(), account, 'sock');

export const configFile = (): string => join(configDir(), 'config.json');

/** A path from the config, with a leading ~ for the home directory. */
export const expandHome = (path: string): string => path.replace(/^~(?=\/)/, homedir());

/** A config file's object, and the workspaces in it, as they are there. Throws when either isn't an object. */
function readRaw(file: string): { raw: JsonObject; workspaces: JsonObject } {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isObject(raw)) throw new Error('it is not an object');
    const workspaces = raw.workspaces ?? {};
    if (!isObject(workspaces)) throw new Error('"workspaces" must be an object');
    return { raw, workspaces };
}

/** A workspace's entry. One that isn't an object has no settings. */
export const entryOf = (workspaces: JsonObject, key: string): JsonObject => {
    const entry = workspaces[key];
    return isObject(entry) ? entry : {};
};

/** As {@link entryOf}, to write back with changes, which would lose one that isn't an object. */
function entryToChange(workspaces: JsonObject, key: string): JsonObject {
    if (!isObject(workspaces[key] ?? {})) throw new Error(`the workspace "${key}" in ${configFile()} must be an object, such as { "room": "agents@conference.example.org" }; fix it there first`);
    return entryOf(workspaces, key);
}

export function loadConfig(): Config {
    let raw: JsonObject = {};
    let workspaces: JsonObject = {};
    try {
        ({ raw, workspaces } = readRaw(configFile()));
    } catch (e) {
        if (codeOf(e) !== 'ENOENT') throw new Error(`can't read ${configFile()}: ${messageOf(e)}`);
    }
    const config = { workspaces, names: raw.names ?? null, sandbox: raw.sandbox ?? null };
    checkWorkspaces(config);
    return config;
}

/**
 * Throw when two workspaces have one room, which says whose an account is, or
 * labels that differ only in case, and so the same shared directories.
 */
export function checkWorkspaces(config: Config): void {
    const all = workspacesOf(config);
    for (const [i, a] of all.entries()) {
        for (const b of all.slice(i + 1)) {
            if (a.room && a.room === b.room) throw new Error(`the workspaces "${a.label}" and "${b.label}" both have the room ${a.room} in ${configFile()}; give each its own`);
            if (a.label.toLowerCase() === b.label.toLowerCase()) throw new Error(`the workspaces "${a.label}" and "${b.label}" in ${configFile()} differ only in case; rename one`);
        }
    }
}

// The opt-ins `allow` takes, and agent-sandbox.sh's setting for each. For docker,
// `kronik sandbox` never passes that on: see grantDocker() in sandbox.js.
export const SANDBOX_ALLOW = { gui: 'ALLOW_GUI', ssh: 'ALLOW_SSH', ssh_dir: 'ALLOW_SSH_DIR', docker: 'ALLOW_DOCKER' };
// What enforces the sandbox: Anthropic's Sandbox Runtime, or agent-sandbox.sh.
export const SANDBOX_BACKENDS = ['srt', 'bwrap'] as const;
/** Whether the sandbox runs on this system: neither backend does elsewhere yet. */
export const sandboxRuns = (): boolean => process.platform === 'linux';
export const LINUX_ONLY = "Kronik's sandbox runs only on Linux so far";
/** What setting "sandbox": false in a config does besides, for whoever is told to. */
export const OFF_EVERYWHERE = 'That turns it off on every machine that has this config, Linux ones too';

/**
 * Throw where the sandbox doesn't run, before anything is written. A script in
 * place of the backend, which the tests use, may run anywhere.
 */
export function checkSandboxRuns(harness: string, env: NodeJS.ProcessEnv = process.env): void {
    if (sandboxRuns() || env.KRONIK_SANDBOX_SCRIPT) return;
    throw new Error(`${LINUX_ONLY}. Start ${harness} without it here. For handoffs, set "sandbox": false in the workspace's entry in ${configFile()}, if that or the top of the file has a sandbox block. ${OFF_EVERYWHERE}`);
}

/** Whether a workspace has a sandbox, by the "sandbox" of its entry and that at the top of the config. */
const wantsSandbox = (own: unknown, top: unknown): boolean => own !== false && (own !== undefined || Boolean(top));
export type SandboxAllow = keyof typeof SANDBOX_ALLOW;
export type SandboxBackend = (typeof SANDBOX_BACKENDS)[number];
const SANDBOX_KEYS = ['backend', 'allow', 'project_root', 'ref_dirs', 'rw_dirs', 'skill_dirs', 'shared_memory', 'env'];

/** A sandbox block as it is in the config. */
interface SandboxBlock {
    backend?: SandboxBackend;
    allow?: SandboxAllow[];
    project_root?: string;
    ref_dirs?: string[];
    rw_dirs?: string[];
    skill_dirs?: string[];
    shared_memory?: boolean;
    env?: Record<string, string>;
}

/** A workspace's sandbox settings, with the top block's in them. */
export interface SandboxSettings extends Required<Omit<SandboxBlock, 'project_root'>> {
    project_root: string | null;
}

const isAllow = (x: string): x is SandboxAllow => Object.hasOwn(SANDBOX_ALLOW, x);
const isBackend = (x: unknown): x is SandboxBackend => SANDBOX_BACKENDS.some((b) => b === x);

function checkSandbox(where: string, sb: unknown): SandboxBlock {
    if (sb === undefined || sb === null) return {};
    if (!isObject(sb)) throw new Error(`"sandbox" ${where} must be an object`);
    const unknown = Object.keys(sb).filter((k) => !SANDBOX_KEYS.includes(k));
    if (unknown.length) throw new Error(`"sandbox" ${where} has ${unknown.map((k) => `"${k}"`).join(', ')}, which it doesn't take (${SANDBOX_KEYS.join(', ')})`);
    const strings = (k: 'allow' | 'ref_dirs' | 'rw_dirs' | 'skill_dirs') => {
        const list = sb[k];
        if (list !== undefined && !isStrings(list)) throw new Error(`"sandbox.${k}" ${where} must be a list of strings`);
        return list;
    };
    const [allow, ref_dirs, rw_dirs, skill_dirs] = [strings('allow'), strings('ref_dirs'), strings('rw_dirs'), strings('skill_dirs')];
    const { backend, project_root, shared_memory, env } = sb;
    const bad = (allow ?? []).filter((a) => !isAllow(a));
    if (bad.length) throw new Error(`"sandbox.allow" ${where} has ${bad.join(', ')}; it takes ${Object.keys(SANDBOX_ALLOW).join(', ')}`);
    if (backend !== undefined && !isBackend(backend)) throw new Error(`"sandbox.backend" ${where} must be ${SANDBOX_BACKENDS.join(' or ')}`);
    if (project_root !== undefined && typeof project_root !== 'string') throw new Error(`"sandbox.project_root" ${where} must be a string`);
    if (shared_memory !== undefined && typeof shared_memory !== 'boolean') throw new Error(`"sandbox.shared_memory" ${where} must be a boolean`);
    if (env !== undefined && !isStringMap(env)) throw new Error(`"sandbox.env" ${where} must map names to strings`);
    return { backend, allow: allow?.filter(isAllow), project_root, ref_dirs, rw_dirs, skill_dirs, shared_memory, env };
}

/**
 * The sandbox settings of a config entry, the top block's with the entry's
 * added, paths expanded, or null when the workspace has none or turns it off.
 * Throws on a malformed block.
 */
export function sandboxSettings(config: Config, key: string): SandboxSettings | null {
    const own = entryOf(config.workspaces, key).sandbox;
    if (!wantsSandbox(own, config.sandbox)) return null;
    const top = checkSandbox('at the top of the config', config.sandbox);
    const mine = checkSandbox(`of workspace "${key}"`, own);
    const both = (k: 'ref_dirs' | 'rw_dirs' | 'skill_dirs') => [...(top[k] ?? []), ...(mine[k] ?? [])].map(expandHome);
    const root = mine.project_root ?? top.project_root;
    return {
        backend: mine.backend ?? top.backend ?? SANDBOX_BACKENDS[0],
        allow: [...new Set([...(top.allow ?? []), ...(mine.allow ?? [])])],
        project_root: root ? expandHome(root) : null,
        ref_dirs: both('ref_dirs'),
        rw_dirs: both('rw_dirs'),
        skill_dirs: both('skill_dirs'),
        shared_memory: mine.shared_memory ?? top.shared_memory ?? false,
        env: { ...top.env, ...mine.env },
    };
}

/** Kronik's own command, which a workspace's sandbox launches agents with. */
export const KRONIK_BIN = fileURLToPath(new URL('../bin/kronik.js', import.meta.url));

/** List a workspace in the config, which may not exist yet. */
export function addWorkspace(key: string, entry: JsonObject): void {
    const link = configFile();
    const file = existsSync(link) ? realpathSync(link) : link;
    const { raw, workspaces } = existsSync(file) ? readRaw(file) : { raw: {}, workspaces: {} };
    mkdirSync(join(file, '..'), { recursive: true });
    writeJson(file, { ...raw, workspaces: { ...workspaces, [key]: entry } });
}

/** The room of a config entry, or null when it names none. */
const roomOf = (entry: JsonObject) => (typeof entry.room === 'string' && entry.room.trim().toLowerCase()) || null;

export const workspacesOf = (config: Config): ConfiguredWorkspace[] =>
    Object.keys(config.workspaces).map((label) => ({ label, room: roomOf(entryOf(config.workspaces, label)) }));

/** Why a workspace without a room has no agents, for an error message. */
export const noRoom = (label: string): string => `"${label}" has no "room" in ${configFile()}; add the one its agents are in, such as "room": "agents@conference.example.org"`;

/**
 * The name of the directories that a workspace's agents share, and no other
 * workspace's may: a label with characters that a path can't take gets a hash.
 */
export function sharedDirName(label: string): string {
    const lower = label.toLowerCase();
    const safe = lower.replace(/[^a-z0-9._-]+/g, '-').replace(/^\.+/, '');
    return safe && safe === lower ? safe : `${safe || 'workspace'}-${createHash('sha256').update(lower).digest('hex').slice(0, 8)}`;
}

/** Add settings to the config entry `key`, which must exist. */
export function addToWorkspace(key: string, settings: JsonObject): void {
    const file = realpathSync(configFile());
    const { raw, workspaces } = readRaw(file);
    writeJson(file, { ...raw, workspaces: { ...workspaces, [key]: { ...entryToChange(workspaces, key), ...settings } } });
}

/** What {@link addWorkspaceSandbox} found and did. */
interface SandboxChange {
    /** The user turned the sandbox off. */
    off: boolean;
    /** The block was added. */
    added: boolean;
    /** The skill dirs that were. */
    skillDirs: string[];
    /** The entry's own, which goes first. */
    launcher: unknown;
    /** Set where the sandbox doesn't run: whether a block, the entry's or the top one, asks for it all the same. */
    unsupported?: { wanted: boolean };
}

/**
 * Give the config entry `key`, which must exist, a sandbox block if it has
 * none, and the block `skillDirs` if neither it nor the top one lists any.
 * `"sandbox": false` is the user's choice, and stays. Where the sandbox doesn't
 * run, nothing is added, or no agent handed off there would start.
 */
export function addWorkspaceSandbox(key: string, skillDirs: string[] = []): SandboxChange {
    // A linked config.json (a dotfiles repo's, say) is written where it is.
    const file = realpathSync(configFile());
    const { raw, workspaces } = readRaw(file);
    if (!Object.hasOwn(workspaces, key)) throw new Error(`there is no workspace "${key}" in ${file}; add it there first`);
    const entry = entryToChange(workspaces, key);
    const launcher = entry.launcher ?? null;
    const off = entry.sandbox === false;
    if (!sandboxRuns()) {
        return { off, added: false, skillDirs: [], launcher, unsupported: { wanted: wantsSandbox(entry.sandbox, raw.sandbox) } };
    }
    if (off) return { off, added: false, skillDirs: [], launcher };
    const added = entry.sandbox === undefined;
    const block: SandboxBlock = added ? {} : checkSandbox(`of workspace "${key}"`, entry.sandbox);
    if (block.skill_dirs || (isObject(raw.sandbox) && raw.sandbox.skill_dirs)) skillDirs = [];
    if (!added && !skillDirs.length) return { off, added, skillDirs, launcher };
    // The block as the user wrote it, in their order.
    const sandbox = { ...(isObject(entry.sandbox) ? entry.sandbox : {}), ...(skillDirs.length ? { skill_dirs: skillDirs } : {}) };
    writeJson(file, { ...raw, workspaces: { ...workspaces, [key]: { ...entry, sandbox } } });
    return { off, added, skillDirs, launcher };
}

/** Write a JSON config file whole, keeping its mode. Only the user can read a new one. */
export function writeJson(file: string, value: unknown): void {
    const tmp = `${file}.${process.pid}.tmp`;
    const mode = (statSync(file, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
    renameSync(tmp, file);
}

/**
 * Which config entry a Herdr workspace uses, by the workspace's id or label.
 * Pure: `pins` maps workspace ids to config keys, and comes back updated.
 *
 * A workspace keeps the entry it was pinned to, so renaming it in Herdr
 * changes nothing. One with no pin matches by label, and is then pinned. While
 * the workspace an entry is pinned to exists, no other one may take that entry
 * by label: two workspaces on one entry would share its XMPP accounts.
 *
 * `live` is the ids of the workspaces Herdr has now, or null when that isn't
 * known. When known, pins to other ids are dropped, so that an id Herdr hands
 * out again doesn't inherit a closed workspace's entry. The `heldBy` returned
 * is the id of the workspace holding the entry this one's label names.
 */
export function resolveWorkspace(
    config: Config,
    workspace: HerdrWorkspace | null,
    pins: Record<string, string>,
    live: ReadonlySet<string> | null,
): { key: string | null; pins: Record<string, string>; heldBy?: string } {
    const has = (key: string) => typeof key === 'string' && Object.hasOwn(config.workspaces, key);
    const kept = Object.fromEntries(Object.entries(pins).filter(([k, v]) => has(v) && (!live || live.has(k))));
    if (!workspace) return { key: null, pins: kept };
    const { workspace_id: id, label } = workspace;
    if (kept[id]) return { key: kept[id], pins: kept };
    if (!has(label)) return { key: null, pins: kept };
    const holder = Object.keys(kept).find((k) => kept[k] === label);
    if (holder) return { key: null, pins: kept, heldBy: holder };
    return { key: label, pins: { ...kept, [id]: label } };
}

/**
 * The settings of a Herdr workspace ({ workspace_id, label }), or null when
 * Kronik doesn't apply there. `label` is the config entry's key, which is the
 * workspace's label when it was first seen: a later rename doesn't change it,
 * nor the accounts it gives. `live` is Herdr's list of workspaces, fetched
 * when not given.
 */
export function workspaceConfig(config: Config, workspace: HerdrWorkspace | null, { live }: { live?: Live } = {}): WorkspaceSettings | null {
    const { key } = pinWorkspace(config, workspace, live);
    if (key === null) return null;
    const ws = entryOf(config.workspaces, key);
    // The command each handed off agent starts under, as argv: the user's
    // own launcher, else Kronik's sandbox when the workspace has one. The
    // block is checked only by `kronik sandbox`, so a mistake in it doesn't
    // stop Kronik in every workspace.
    const sandbox = wantsSandbox(ws.sandbox, config.sandbox);
    return {
        label: key,
        room: roomOf(ws),
        get launcher() {
            const own = ws.launcher || null;
            if (own !== null && typeof own !== 'string') throw new Error(`"launcher" of workspace "${key}" in ${configFile()} must be a string`);
            return own ? [expandHome(own)] : sandbox ? [KRONIK_BIN, 'sandbox'] : null;
        },
    };
}

/** Why Kronik doesn't apply in a workspace, for an error message. */
export function notSetUp(config: Config, workspace: HerdrWorkspace | null, { live }: { live?: Live } = {}): string {
    const label = workspace?.label ?? '(none)';
    const { heldBy } = pinWorkspace(config, workspace, live);
    if (heldBy) return `Kronik's entry "${label}" belongs to another Herdr workspace (${heldBy}), so it isn't set up for this one`;
    return `Kronik isn't set up for workspace "${label}"`;
}

// One file per pinned workspace, workspaces/<id>.json holding its entry's key,
// so that a change is one atomic rename and no lock is needed: the relay,
// hooks and commands write at once, but each only for the workspaces it sees.
const PIN_DIR = 'workspaces';

function readPins(): Record<string, string> {
    return Object.fromEntries(readRecords(PIN_DIR).filter((r): r is [string, string] => typeof r[1] === 'string'));
}

function pinWorkspace(config: Config, workspace: HerdrWorkspace | null, live?: Live) {
    const pins = readPins();
    const result = resolveWorkspace(config, workspace, pins, liveIds(live));
    try {
        for (const [id, key] of Object.entries(result.pins)) if (pins[id] !== key) writeState(recordFile(PIN_DIR, id), key);
        for (const id of Object.keys(pins)) if (!(id in result.pins)) removeRecord(PIN_DIR, id);
    } catch {
        // A state dir we can't write, as in some sandboxes: the lookup stands, unsaved.
    }
    return result;
}

function liveIds(live?: Live): Set<string> | null {
    try {
        return new Set((live ?? herdr.listWorkspaces()).map((w) => w.workspace_id));
    } catch {
        return null; // Can't tell: keep every pin.
    }
}

/**
 * What a state file holds, or `fallback`. The type is the caller's word for
 * it: Kronik wrote the file, though perhaps an earlier version of it.
 */
export function readState<T>(name: string, fallback: T): T {
    try {
        return JSON.parse(readFileSync(join(stateDir(), name), 'utf8')) ?? fallback;
    } catch {
        return fallback;
    }
}

/** Write a state file whole, so a reader never sees half of it. */
export function writeState(name: string, value: unknown, { mode }: { mode?: number } = {}): void {
    const path = join(stateDir(), name);
    mkdirSync(join(path, '..'), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode });
    renameSync(tmp, path);
}

// Records that the relay, hooks and commands all write: one file each,
// <dir>/<key>.json, so that a change to one is a single atomic rename or
// unlink. In one shared file, a process that read it before another's write
// would undo that write with its own.

/** The state file of the record `key` in `dir`, for readState and writeState. */
export const recordFile = (dir: string, key: string): string => join(dir, `${encodeURIComponent(key)}.json`);

/** Every record in `dir`, by its key. As for {@link readState}, its type is the caller's word. */
export function readRecords<T = unknown>(dir: string): [key: string, value: T | null][] {
    let names: string[] = [];
    try {
        names = readdirSync(join(stateDir(), dir));
    } catch {
        return []; // None yet.
    }
    // Not writeState's temp files, which are about to be renamed.
    return names
        .filter((n) => n.endsWith('.json'))
        .map((n) => [decodeURIComponent(n.slice(0, -'.json'.length)), readState<T | null>(join(dir, n), null)]);
}

export const removeRecord = (dir: string, key: string): void => rmSync(join(stateDir(), recordFile(dir, key)), { force: true });

/**
 * Remove a record as it was read, unless another process has replaced it
 * since. Whether it's gone.
 */
export function removeRecordIfSame(dir: string, key: string, value: unknown): boolean {
    if (!isDeepStrictEqual(readState<unknown>(recordFile(dir, key), null), value)) return false;
    removeRecord(dir, key);
    return true;
}
