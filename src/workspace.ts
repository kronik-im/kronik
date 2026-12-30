// Which of the config's workspaces something belongs to.
//
// In Herdr, that is the entry with the workspace's label. Kronik pins each
// workspace's Herdr id to its entry the first time it sees it (in
// $XDG_STATE_HOME/kronik/workspaces/), so renaming the workspace in Herdr
// afterwards keeps the entry.
//
// Anywhere else it goes by the directory: an entry's "dirs" lists those of the
// workspace. Of a repo, that is its main checkout, which stands for every
// directory in it and for its linked worktrees, wherever those are.

import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import * as herdr from './herdr.js';
import {
    addToWorkspace,
    configFile,
    entryOf,
    expandHome,
    readRecords,
    recordFile,
    removeRecord,
    workspaceSettings,
    writeState,
    type Config,
    type WorkspaceSettings,
} from './config.js';
import { isStrings } from './json.js';
import { checkoutOf, under } from './paths.js';

/** A Herdr workspace, as far as its config entry depends on it. */
type HerdrWorkspace = Pick<herdr.Workspace, 'workspace_id' | 'label'>;
type Live = readonly Pick<herdr.Workspace, 'workspace_id'>[];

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
    return key === null ? null : workspaceSettings(config, key);
}

/** Why Kronik doesn't apply in a Herdr workspace, for an error message. */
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

/** A directory's real path, or the path as given when it isn't there, as on another machine with this config. */
function real(dir: string): string {
    try {
        return realpathSync(dir);
    } catch {
        return resolve(dir);
    }
}

interface Listed {
    key: string;
    dir: string;
}

/** What is wrong with the "dirs" of the workspace `key`. */
interface Problem {
    key: string;
    text: string;
}

const dirsIn = (key: string) => `"dirs" of workspace "${key}" in ${configFile()}`;

/** The directories in a workspace's "dirs", without what isn't one, which is in `malformed`. */
function dirsOf(config: Config, key: string): { listed: Listed[]; malformed: Problem[] } {
    const dirs = entryOf(config.workspaces, key).dirs ?? [];
    const items: unknown[] = Array.isArray(dirs) ? dirs : [dirs];
    const paths = items.flatMap((d) => (typeof d === 'string' ? [expandHome(d)] : [])).filter(isAbsolute);
    const wrong = !Array.isArray(dirs) || paths.length < items.length;
    return {
        listed: Array.isArray(dirs) ? paths.map((dir) => ({ key, dir: real(dir) })) : [],
        malformed: wrong ? [{ key, text: `${dirsIn(key)} must be a list of directories, each from / or ~/` }] : [],
    };
}

/**
 * The entry whose "dirs" has `project` or the nearest directory above it. What
 * is wrong with other workspaces' "dirs" mustn't stop Kronik in this one, but
 * may be why theirs isn't the one found, so it is in `problems`. Throws when
 * two workspaces have the directory found. `exact` is whether that is `project`
 * itself, which leaves no doubt.
 */
function findDir(config: Config, project: string): { found: Listed | null; exact: boolean; problems: Problem[] } {
    const all = Object.keys(config.workspaces).map((key) => dirsOf(config, key));
    const listed = all.flatMap((d) => d.listed);
    const [found = null, ...others] = listed.filter(({ dir }) => under(project, [dir])).sort((a, b) => b.dir.length - a.dir.length);
    const other = others.find((o) => o.dir === found?.dir && o.key !== found.key);
    if (found && other)
        throw new Error(`the workspaces "${found.key}" and "${other.key}" both list ${found.dir} in "dirs" in ${configFile()}; take it out of one`);
    // A checkout goes by its top, so a directory inside it, or a linked worktree, doesn't count for it.
    // Where the checkout is listed too, it is there for the repos in it.
    const exact = found?.dir === project;
    const inside = listed.filter(({ key, dir }) => !exact && key !== found?.key && dir !== project && checkoutOf(dir) === project);
    return {
        found,
        exact,
        problems: [
            ...all.flatMap((d) => d.malformed),
            ...inside.map(({ key, dir }) => ({ key, text: `${dirsIn(key)} has ${dir}, which is part of ${project}; list that instead` })),
        ],
    };
}

/**
 * The key of the config entry for a directory, this one by default, outside
 * Herdr: of a repo, for its main checkout. `problems` is what is wrong with entries that were passed
 * over. Throws, with how to change that, when no workspace lists it.
 */
export function keyHere(config: Config, dir = process.cwd()): { key: string; exact: boolean; problems: string[] } {
    const cwd = real(dir);
    const checkout = checkoutOf(cwd);
    const { found, exact, problems } = findDir(config, checkout ?? cwd);
    const texts = problems.map((p) => p.text);
    if (found) return { key: found.key, exact, problems: texts };
    const byHand = `add it to the workspace's "dirs" in ${configFile()}`;
    // Setup adds only a repo.
    const fix = checkout ? `Run "kronik setup <workspace>" there, with --room and --agents if the workspace is new, or ${byHand}` : `If it is one's, ${byHand}`;
    throw new Error([`no workspace lists ${checkout ?? cwd}. ${fix}`, ...texts].join('. Also, '));
}

/** As {@link keyHere}, for writing to that entry: throws too when another workspace might be the one meant. */
export function sureKeyHere(config: Config): string {
    const { key, exact, problems } = keyHere(config);
    if (problems.length && !exact)
        throw new Error(`"${key}" may not be the workspace meant here: ${problems.join('. Also, ')}. Fix that first, or name the workspace to set up`);
    return key;
}

/** The workspace this process is in. */
export interface OwnWorkspace {
    ws: WorkspaceSettings;
    /** The Herdr workspace, or null outside Herdr. */
    workspace: herdr.Workspace | null;
    /** What is wrong with other entries, which may be why this one was found. */
    problems: string[];
}

/**
 * The workspace this process is in: its Herdr pane's, else the one called
 * `name`, else that of its directory. Throws why there is none. A name is for
 * outside Herdr only.
 */
export function ownWorkspace(config: Config, name?: string): OwnWorkspace {
    if (herdr.inHerdr()) {
        const id = herdr.ownWorkspaceId();
        const workspace = id ? herdr.getWorkspace(id) : null;
        const ws = workspaceConfig(config, workspace);
        if (!ws) throw new Error(notSetUp(config, workspace));
        return { ws, workspace, problems: [] };
    }
    return workspaceOutside(config, name);
}

/**
 * The workspace outside Herdr: the one called `name`, else that of `dir`, this
 * process's own directory by default. Throws why there is none.
 */
export function workspaceOutside(config: Config, name?: string, dir?: string): OwnWorkspace {
    if (name !== undefined && !Object.hasOwn(config.workspaces, name)) throw new Error(`there is no workspace "${name}" in ${configFile()}`);
    const { key, problems } = name === undefined ? keyHere(config, dir) : { key: name, problems: [] };
    return { ws: workspaceSettings(config, key), workspace: null, problems };
}

/** The repo that `kronik setup` is run in, for a workspace's "dirs". */
export interface DirPlan {
    /** The directory to add, or null when there is nothing to. */
    add: string | null;
    /** What stands in the way, or is wrong with the "dirs" of other workspaces. */
    problems: string[];
    /** What the user may want to do. */
    hint?: string;
}

/**
 * Whether the repo this process runs in is to be added to the "dirs" of the
 * workspace `key`, which `config` has. Not in Herdr, where a workspace goes by
 * its label, nor outside a repo: that may be anywhere, such as the home directory.
 * Throws when the workspace's own "dirs" have to be fixed first.
 */
export function planDir(config: Config, key: string, cwd = process.cwd()): DirPlan {
    if (herdr.inHerdr()) return { add: null, problems: [] };
    const own = dirsOf(config, key);
    if (own.malformed.length) throw new Error(own.malformed[0].text);
    const dir = checkoutOf(real(cwd));
    if (!dir) {
        if (own.listed.length) return { add: null, problems: [] };
        return {
            add: null,
            problems: [],
            hint: `"${key}" lists no directories yet. For agents in a plain terminal, run "kronik setup" with its name in its repo, or add "dirs" to its entry in ${configFile()}.`,
        };
    }
    const { found, problems } = findDir(config, dir);
    // Its own may have a directory in this repo: that is right once the repo is added.
    const texts = problems.filter((p) => p.key !== key).map((p) => p.text);
    if (found?.key === key) return { add: null, problems: texts };
    if (found?.dir === dir)
        return { add: null, problems: [...texts, `${dir} was not added to "${key}", as the workspace "${found.key}" lists it in ${configFile()}`] };
    return { add: dir, problems: texts };
}

/** Add a directory to a workspace's "dirs", keeping those there. Returns what to tell the user. */
export function addDir(config: Config, key: string, dir: string): string {
    const dirs = entryOf(config.workspaces, key).dirs;
    addToWorkspace(key, { dirs: [...(isStrings(dirs) ? dirs : []), dir] });
    return `Added ${dir} to the "dirs" of "${key}" in ${configFile()}.`;
}
