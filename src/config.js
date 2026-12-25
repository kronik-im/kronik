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

const xdg = (name, fallback) => process.env[name] || join(homedir(), fallback);

export const configDir = () => process.env.KRONIK_CONFIG_DIR || join(xdg('XDG_CONFIG_HOME', '.config'), 'kronik');
export const stateDir = () => process.env.KRONIK_STATE_DIR || join(xdg('XDG_STATE_HOME', '.local/state'), 'kronik');

/**
 * Where the relay's sockets go, one directory per agent account:
 * /run/user/<uid>/kronik, from the user id rather than the environment, so
 * the relay and whoever starts an agent agree on it. Without that directory,
 * run/ in the state dir: that one depends on KRONIK_STATE_DIR or
 * XDG_STATE_HOME, so on such a system the relay and every agent launcher
 * must agree on those. KRONIK_RUNTIME_DIR overrides it, for tests.
 */
export function runtimeDir() {
    if (process.env.KRONIK_RUNTIME_DIR) return process.env.KRONIK_RUNTIME_DIR;
    const run = `/run/user/${process.getuid()}`;
    return existsSync(run) ? join(run, 'kronik') : join(stateDir(), 'run');
}

/** The relay's socket for an agent account, which a launcher reaches by mounting its directory. */
export const socketPath = (account) => join(runtimeDir(), account, 'sock');

export const configFile = () => join(configDir(), 'config.json');

/** A path from the config, with a leading ~ for the home directory. */
export const expandHome = (path) => path.replace(/^~(?=\/)/, homedir());

export function loadConfig() {
    let raw = {};
    try {
        raw = JSON.parse(readFileSync(configFile(), 'utf8'));
    } catch (e) {
        if (e.code !== 'ENOENT') throw new Error(`can't read ${configFile()}: ${e.message}`);
    }
    const config = { workspaces: raw.workspaces ?? {}, names: raw.names ?? null, sandbox: raw.sandbox ?? null };
    checkWorkspaces(config);
    return config;
}

/**
 * Throw when two workspaces have one room, which says whose an account is, or
 * labels that differ only in case, and so the same shared directories.
 */
export function checkWorkspaces(config) {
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
export const SANDBOX_BACKENDS = ['srt', 'bwrap'];
const SANDBOX_KEYS = ['backend', 'allow', 'project_root', 'ref_dirs', 'rw_dirs', 'skill_dirs', 'shared_memory', 'env'];

function checkSandbox(where, sb) {
    if (sb === undefined || sb === null) return {};
    if (typeof sb !== 'object' || Array.isArray(sb)) throw new Error(`"sandbox" ${where} must be an object`);
    const unknown = Object.keys(sb).filter((k) => !SANDBOX_KEYS.includes(k));
    if (unknown.length) throw new Error(`"sandbox" ${where} has ${unknown.map((k) => `"${k}"`).join(', ')}, which it doesn't take (${SANDBOX_KEYS.join(', ')})`);
    for (const k of ['allow', 'ref_dirs', 'rw_dirs', 'skill_dirs']) {
        if (sb[k] !== undefined && !(Array.isArray(sb[k]) && sb[k].every((x) => typeof x === 'string'))) {
            throw new Error(`"sandbox.${k}" ${where} must be a list of strings`);
        }
    }
    const bad = (sb.allow ?? []).filter((a) => !Object.hasOwn(SANDBOX_ALLOW, a));
    if (bad.length) throw new Error(`"sandbox.allow" ${where} has ${bad.join(', ')}; it takes ${Object.keys(SANDBOX_ALLOW).join(', ')}`);
    if (sb.backend !== undefined && !SANDBOX_BACKENDS.includes(sb.backend)) throw new Error(`"sandbox.backend" ${where} must be ${SANDBOX_BACKENDS.join(' or ')}`);
    if (sb.project_root !== undefined && typeof sb.project_root !== 'string') throw new Error(`"sandbox.project_root" ${where} must be a string`);
    if (sb.shared_memory !== undefined && typeof sb.shared_memory !== 'boolean') throw new Error(`"sandbox.shared_memory" ${where} must be a boolean`);
    if (sb.env !== undefined && (typeof sb.env !== 'object' || Array.isArray(sb.env) || !Object.values(sb.env).every((v) => typeof v === 'string'))) {
        throw new Error(`"sandbox.env" ${where} must map names to strings`);
    }
    return sb;
}

/**
 * The sandbox settings of a config entry, the top block's with the entry's
 * added, paths expanded: { backend, allow, project_root, ref_dirs, rw_dirs,
 * skill_dirs, shared_memory, env }, or null when the workspace has none or turns it off. Throws on a
 * malformed block.
 */
export function sandboxSettings(config, key) {
    const own = config.workspaces[key]?.sandbox;
    if (own === false) return null;
    if (!config.sandbox && own === undefined) return null;
    const top = checkSandbox('at the top of the config', config.sandbox);
    const mine = checkSandbox(`of workspace "${key}"`, own);
    const both = (k) => [...(top[k] ?? []), ...(mine[k] ?? [])];
    const root = mine.project_root ?? top.project_root;
    return {
        backend: mine.backend ?? top.backend ?? SANDBOX_BACKENDS[0],
        allow: [...new Set(both('allow'))],
        project_root: root ? expandHome(root) : null,
        ref_dirs: both('ref_dirs').map(expandHome),
        rw_dirs: both('rw_dirs').map(expandHome),
        skill_dirs: both('skill_dirs').map(expandHome),
        shared_memory: mine.shared_memory ?? top.shared_memory ?? false,
        env: { ...top.env, ...mine.env },
    };
}

/** Kronik's own command, which a workspace's sandbox launches agents with. */
export const KRONIK_BIN = fileURLToPath(new URL('../bin/kronik.js', import.meta.url));

/** List a workspace in the config, which may not exist yet. */
export function addWorkspace(key, entry) {
    const link = configFile();
    const file = existsSync(link) ? realpathSync(link) : link;
    const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    mkdirSync(join(file, '..'), { recursive: true });
    writeJson(file, { ...raw, workspaces: { ...raw.workspaces, [key]: entry } });
}

/** The room of a config entry, or null when it names none. */
const roomOf = (entry) => (typeof entry?.room === 'string' && entry.room.trim().toLowerCase()) || null;

/** The configured workspaces: [{ label, room }]. */
export const workspacesOf = (config) => Object.entries(config.workspaces).map(([label, entry]) => ({ label, room: roomOf(entry) }));

/** Why a workspace without a room has no agents, for an error message. */
export const noRoom = (label) => `"${label}" has no "room" in ${configFile()}; add the one its agents are in, such as "room": "agents@conference.example.org"`;

/**
 * The name of the directories that a workspace's agents share, and no other
 * workspace's may: a label with characters that a path can't take gets a hash.
 */
export function sharedDirName(label) {
    const lower = label.toLowerCase();
    const safe = lower.replace(/[^a-z0-9._-]+/g, '-').replace(/^\.+/, '');
    return safe && safe === lower ? safe : `${safe || 'workspace'}-${createHash('sha256').update(lower).digest('hex').slice(0, 8)}`;
}

/** Add settings to the config entry `key`, which must exist. */
export function addToWorkspace(key, settings) {
    const file = realpathSync(configFile());
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    raw.workspaces[key] = { ...raw.workspaces[key], ...settings };
    writeJson(file, raw);
}

/**
 * Give the config entry `key`, which must exist, a sandbox block if it has
 * none, and the block `skillDirs` if neither it nor the top one lists any.
 * `"sandbox": false` is the user's choice, and stays. Returns { off, added,
 * skillDirs, launcher }: whether it is off like that, whether the block was
 * added, the skill dirs that were, and the entry's own launcher, which goes first.
 */
export function addWorkspaceSandbox(key, skillDirs = []) {
    // A linked config.json (a dotfiles repo's, say) is written where it is.
    const file = realpathSync(configFile());
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const entries = raw.workspaces ?? {};
    if (!Object.hasOwn(entries, key)) throw new Error(`there is no workspace "${key}" in ${file}; add it there first`);
    const entry = entries[key] ?? {};
    const launcher = entry.launcher ?? null;
    if (entry.sandbox === false) return { off: true, added: false, skillDirs: [], launcher };
    const added = entry.sandbox === undefined;
    const block = added ? {} : checkSandbox(`of workspace "${key}"`, entry.sandbox);
    if (block.skill_dirs || raw.sandbox?.skill_dirs) skillDirs = [];
    if (!added && !skillDirs.length) return { off: false, added, skillDirs, launcher };
    entries[key] = { ...entry, sandbox: { ...block, ...(skillDirs.length && { skill_dirs: skillDirs }) } };
    writeJson(file, raw);
    return { off: false, added, skillDirs, launcher };
}

/** Write a JSON config file whole, keeping its mode. Only the user can read a new one. */
export function writeJson(file, value) {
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
 * @param {{ workspaces: object }} config
 * @param {{ workspace_id: string, label: string } | null} workspace
 * @param {Record<string, string>} pins
 * @param {Set<string> | null} live The ids of the workspaces Herdr has now, or
 *   null when that isn't known. When known, pins to other ids are dropped, so
 *   that an id Herdr hands out again doesn't inherit a closed workspace's entry.
 * @returns {{ key: string | null, pins: Record<string, string>, heldBy?: string }}
 *   `heldBy` is the id of the workspace holding the entry this one's label names.
 */
export function resolveWorkspace(config, workspace, pins, live) {
    const has = (key) => typeof key === 'string' && Object.hasOwn(config.workspaces, key);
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
export function workspaceConfig(config, workspace, { live } = {}) {
    const { key } = pinWorkspace(config, workspace, live);
    if (key === null) return null;
    const ws = config.workspaces[key] ?? {};
    // The command each handed off agent starts under, as argv: the user's
    // own launcher, else Kronik's sandbox when the workspace has one. The
    // block is checked only by `kronik sandbox`, so a mistake in it doesn't
    // stop Kronik in every workspace.
    const sandbox = ws.sandbox !== false && (ws.sandbox !== undefined || Boolean(config.sandbox));
    const launcher = ws.launcher ? [expandHome(ws.launcher)] : sandbox ? [KRONIK_BIN, 'sandbox'] : null;
    return { label: key, room: roomOf(ws), launcher };
}

/** Why Kronik doesn't apply in a workspace, for an error message. */
export function notSetUp(config, workspace, { live } = {}) {
    const label = workspace?.label ?? '(none)';
    const { heldBy } = pinWorkspace(config, workspace, live);
    if (heldBy) return `Kronik's entry "${label}" belongs to another Herdr workspace (${heldBy}), so it isn't set up for this one`;
    return `Kronik isn't set up for workspace "${label}"`;
}

// One file per pinned workspace, workspaces/<id>.json holding its entry's key,
// so that a change is one atomic rename and no lock is needed: the relay,
// hooks and commands write at once, but each only for the workspaces it sees.
const PIN_DIR = 'workspaces';

function readPins() {
    return Object.fromEntries(readRecords(PIN_DIR).filter(([, key]) => typeof key === 'string'));
}

function pinWorkspace(config, workspace, live) {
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

function liveIds(live) {
    try {
        return new Set((live ?? herdr.listWorkspaces()).map((w) => w.workspace_id));
    } catch {
        return null; // Can't tell: keep every pin.
    }
}

export function readState(name, fallback) {
    try {
        return JSON.parse(readFileSync(join(stateDir(), name), 'utf8')) ?? fallback;
    } catch {
        return fallback;
    }
}

/** Write a state file whole, so a reader never sees half of it. */
export function writeState(name, value, { mode } = {}) {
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
export const recordFile = (dir, key) => join(dir, `${encodeURIComponent(key)}.json`);

/** Every record in `dir`: [[key, value]]. */
export function readRecords(dir) {
    let names = [];
    try {
        names = readdirSync(join(stateDir(), dir));
    } catch {
        return []; // None yet.
    }
    // Not writeState's temp files, which are about to be renamed.
    return names
        .filter((n) => n.endsWith('.json'))
        .map((n) => [decodeURIComponent(n.slice(0, -'.json'.length)), readState(join(dir, n), null)]);
}

export const removeRecord = (dir, key) => rmSync(join(stateDir(), recordFile(dir, key)), { force: true });

/**
 * Remove a record as it was read, unless another process has replaced it
 * since. Whether it's gone.
 */
export function removeRecordIfSame(dir, key, value) {
    if (!isDeepStrictEqual(readState(recordFile(dir, key), null), value)) return false;
    removeRecord(dir, key);
    return true;
}
