// Which of the config's workspaces something belongs to.
//
// In a host that has workspaces of its own, such as Herdr, that is for the host
// to say (see host.ts).
//
// Anywhere else it goes by the directory: an entry's "dirs" lists those of the
// workspace. Of a repo, that is its main checkout, which stands for every
// directory in it and for its linked worktrees, wherever those are.

import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { HostWorkspace } from './host.js';
import { ownHost, requireHost } from './hosts.js';
import { addToWorkspace, configFile, entryOf, expandHome, workspaceSettings, type Config, type WorkspaceSettings } from './config.js';
import { isStrings } from './json.js';
import { checkoutOf, under } from './paths.js';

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
 * The key of the config entry for this directory: of a repo, for
 * its main checkout. `problems` is what is wrong with entries that were passed
 * over. Throws, with how to change that, when no workspace lists it.
 */
export function keyHere(config: Config): { key: string; exact: boolean; problems: string[] } {
    const cwd = real(process.cwd());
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
    /** What the host calls it, or null when it has no workspaces of its own. */
    name: string | null;
    /** What is wrong with other entries, which may be why this one was found. */
    problems: string[];
}

/** Whether the host this process runs in settles which workspace it is in. */
export const settledByHost = (): boolean => ownHost()?.hasWorkspaces ?? false;

/** The host's own workspace that this process is in, or null when the host can't say. Only where it has them (see settledByHost). */
export const hostWorkspace = (config: Config): HostWorkspace | null => requireHost().ownWorkspace(config);

/**
 * The workspace this process is in: the one its host says, else the one called
 * `name`, else that of its directory. Throws why there is none. A name is for
 * where no host settles it.
 */
export function ownWorkspace(config: Config, name?: string): OwnWorkspace {
    if (settledByHost()) {
        const found = hostWorkspace(config);
        if (found?.key == null) throw new Error(found?.problem ?? `Kronik isn't set up for workspace "(none)"`);
        return { ws: workspaceSettings(config, found.key), name: found.name, problems: [] };
    }
    if (name !== undefined && !Object.hasOwn(config.workspaces, name)) throw new Error(`there is no workspace "${name}" in ${configFile()}`);
    const { key, problems } = name === undefined ? keyHere(config) : { key: name, problems: [] };
    return { ws: workspaceSettings(config, key), name: null, problems };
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
 * workspace `key`, which `config` has. Not where the host settles whose it is,
 * nor outside a repo: that may be anywhere, such as the home directory.
 * Throws when the workspace's own "dirs" have to be fixed first.
 */
export function planDir(config: Config, key: string, cwd = process.cwd()): DirPlan {
    if (settledByHost()) return { add: null, problems: [] };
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
