// Where a sandboxed Codex keeps what is its own: its sessions, its databases
// and its config.toml. Every Codex that shares these can prompt the others,
// with `codex queue`, so no two that run have the same.
//
// They are kept between launches, for `codex resume`, by the directory the
// agent starts in, and those of a checkout's worktrees together. When several run there at once, each has another, numbered.
// agent-sandbox.sh's take_codex_home does the same, with the same directories
// and locks.

import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, utimesSync, type Dirent } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codeOf } from '../json.js';

const CODEX_CONFIG = fileURLToPath(new URL('../../sandbox/codex-config.mjs', import.meta.url));
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The directories of Codex's that are the sandbox's own. */
export const CODEX_OWN_DIRS = [
    'sessions',
    'archived_sessions',
    'attachments',
    'generated_images',
    'log',
    'memories',
    'memories_v2',
    'rollout-images',
    'visualizations',
    'worktrees',
];
/** The files. Its databases are the sandbox's own too, by CODEX_SQLITE_HOME. */
export const CODEX_OWN_FILES = ['config.toml', 'history.jsonl', 'session_index.jsonl'];

/**
 * Lock `file` for as long as the descriptor returned is open, or this process
 * runs. Returns false when another has it, and null when it can't be locked at
 * all. flock(1) locks our descriptor.
 */
export function lock(file: string): number | false | null {
    const fd = openSync(file, 'a', 0o600);
    const { status } = spawnSync('flock', ['-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (status !== 0) closeSync(fd);
    return status === 0 ? fd : status === 75 ? false : null;
}

const isRealDir = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** The files in `dir` and below. An agent can write there, so no link is followed, and what can't be read isn't there. */
function* filesIn(dir: string): Generator<string> {
    let entries: Dirent[] = [];
    try {
        if (!isRealDir(dir)) return;
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        // Its mode, or it went away.
    }
    for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) yield* filesIn(path);
        else if (entry.isFile()) yield path;
    }
}

/** When `file` was written, or 0 when it can't be looked at. */
const mtimeOf = (file: string): number => {
    try {
        return lstatSync(file).mtimeMs;
    } catch {
        return 0;
    }
};

interface Wanted {
    /** The directory with those of a workspace, made if it isn't there. */
    top: string;
    /** Which of its directories: that of where the agent starts. */
    key: string;
    /** The host's Codex state, for its config. */
    state: string;
    /** Codex's arguments, which may name a session. */
    args: readonly string[];
}

interface Home {
    dir: string;
    /** The descriptor that holds it for as long as it's open. */
    lock: number;
}

/** A home that no other sandbox has: the one with the session `args` name, else the one used last. */
export function takeCodexHome({ top, key, state, args }: Wanted): Home {
    mkdirSync(join(top, key), { recursive: true, mode: 0o700 });
    const base = realpathSync(join(top, key));
    const id = args.find((arg) => ID.test(arg))?.toLowerCase();
    const homes = readdirSync(base)
        .filter((name) => /^\d+$/.test(name) && isRealDir(join(base, name)))
        .map((name) => {
            // An agent can have changed the mode of its home.
            chmodSync(join(base, name), 0o700);
            const files = ['sessions', 'archived_sessions'].map((sessions) => [...filesIn(join(base, name, sessions))]);
            return {
                n: Number(name),
                wanted: id !== undefined && files.flat().some((file) => basename(file).includes(id)),
                // The one `resume --last` is after may have been started before another.
                session: files[0].reduce((last, file) => Math.max(last, mtimeOf(file)), 0),
                started: mtimeOf(join(base, `${name}.lock`)),
            };
        })
        .sort((a, b) => b.session - a.session || b.started - a.started);
    const there = homes.map((home) => home.n);
    const wanted = homes.find((home) => home.wanted)?.n;
    const take = (n: number): Home | null => {
        const file = join(base, `${n}.lock`);
        const locked = lock(file);
        // Two agents in one would be able to prompt each other.
        if (locked === null) throw new Error(`${file} can't be locked, so another agent could get the same Codex sessions. Is flock installed?`);
        if (locked === false) return null;
        utimesSync(file, new Date(), new Date());
        return { dir: join(base, `${n}`), lock: locked };
    };
    if (wanted) {
        const home = take(wanted);
        if (!home) throw new Error(`the Codex session ${id} belongs to a sandbox that is still running`);
        return makeHome(home, top, state);
    }
    for (const n of there) {
        const home = take(n);
        if (home) return makeHome(home, top, state);
    }
    for (let n = Math.max(0, ...there) + 1; ; n++) {
        const home = take(n);
        if (home) return makeHome(home, top, state);
    }
}

/** Make what Codex can't through a link, and its config.toml. */
function makeHome(taken: Home, top: string, state: string): Home {
    const home = taken.dir;
    for (const dir of [home, ...CODEX_OWN_DIRS.map((name) => join(home, name))]) {
        try {
            mkdirSync(dir, { mode: 0o700 });
        } catch (e) {
            if (codeOf(e) !== 'EEXIST') throw e;
        }
    }
    const others = readdirSync(top)
        .flatMap((key) => (isRealDir(join(top, key)) ? readdirSync(join(top, key)).map((n) => join(top, key, n)) : []))
        .filter((dir) => /^\d+$/.test(basename(dir)) && dir !== home);
    const configs = [home, ...others].map((dir) => join(dir, 'config.toml'));
    const { status } = spawnSync(process.execPath, [CODEX_CONFIG, join(state, 'config.toml'), ...configs], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (status !== 0) throw new Error(`can't bring Codex's ${configs[0]} up to date`);
    return taken;
}
