// Questions about paths that decide what a sandbox mounts.

import {
    closeSync,
    constants,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readSync,
    readlinkSync,
    realpathSync,
    statSync,
    type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { codeOf } from './json.js';

export const isDir = (p: string): boolean => {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
};

export const isFile = (p: string): boolean => {
    try {
        return statSync(p).isFile();
    } catch {
        return false;
    }
};

export const isLink = (p: string): boolean => lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/** Whether `p` is one of `dirs` or inside one. */
export const under = (p: string, dirs: readonly string[]): boolean => dirs.some((d) => p === d || p.startsWith(d === '/' ? d : `${d}/`));

/** The directories in a REF_DIRS or RW_DIRS setting: split at spaces, or at line breaks if there are any. */
export const splitDirs = (list = ''): string[] => list.split(list.includes('\n') ? '\n' : /\s+/).filter(Boolean);

/**
 * What is at the real path `p`, as "<device>:<inode>", or null when `p` leads
 * elsewhere. Both come from one open file, so no swap of `p` can come between.
 */
export function idAt(p: string): string | null {
    let fd: number | undefined;
    try {
        fd = openSync(p, constants.O_RDONLY | constants.O_NONBLOCK);
        if (readlinkSync(`/proc/self/fd/${fd}`) !== p) return null;
        const { dev, ino } = fstatSync(fd, { bigint: true });
        return `${dev}:${ino}`;
    } catch {
        return null;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

/**
 * Make the directories `names`, each in the one before, in the directory at the
 * real path `dir`. Each is made in the directory that is open, not by its path,
 * so nothing is made elsewhere when one is swapped for a link meanwhile. Throws
 * when `dir` has moved, or one of them is there and isn't a directory.
 */
export function makeDirsIn(dir: string, names: readonly string[]): void {
    const open = (p: string) => openSync(p, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    let fd = open(dir);
    try {
        if (readlinkSync(`/proc/self/fd/${fd}`) !== dir) throw new Error(`${dir} has moved`);
        for (const name of names) {
            const at = `/proc/self/fd/${fd}/${name}`;
            try {
                mkdirSync(at);
            } catch (e) {
                if (codeOf(e) !== 'EEXIST') throw e;
            }
            const next = open(at);
            closeSync(fd);
            fd = next;
        }
    } finally {
        closeSync(fd);
    }
}

// Room for one path, which is all any of these files of git's holds.
const MAX_GIT_FILE = 8 * 1024;

/**
 * The text of a small regular file. Throws on anything else: an agent could
 * put a pipe or a device in a file's place, and reading that would never end.
 * Without `follow`, on a link too.
 */
export function readSmall(p: string, { max = MAX_GIT_FILE, follow = true } = {}): string {
    const fd = openSync(p, constants.O_RDONLY | constants.O_NONBLOCK | (follow ? 0 : constants.O_NOFOLLOW));
    try {
        if (!fstatSync(fd).isFile()) throw new Error(`${p} is not a file`);
        const buf = Buffer.alloc(max + 1);
        const n = readSync(fd, buf, 0, buf.length, 0);
        if (n > max) throw new Error(`${p} is too large`);
        return buf.toString('utf8', 0, n);
    } finally {
        closeSync(fd);
    }
}

/**
 * The nearest directory at or above `from` for which `holds` is true,
 * stopping below the home directory so that is never mounted whole.
 */
export function codeDir(from: string, holds: (dir: string) => boolean): string | null {
    const home = realpathSync(homedir());
    for (let dir = from; dir !== '/' && dir !== home; dir = dirname(dir)) {
        if (holds(dir)) return dir;
    }
    return null;
}

/** Whether mounting `p`, a real path, would take in the whole home directory, or all of /. */
export const holdsHome = (p: string): boolean => under(realpathSync(homedir()), [p]);

/** The nearest checkout marker, regardless of what its contents say. */
function gitMarker(dir: string): { top: string; dot: string; stat: Stats } | null {
    for (let d = dir; ; d = dirname(d)) {
        const dot = join(d, '.git');
        let stat: Stats | null = null;
        try {
            stat = lstatSync(dot);
        } catch {
            // Not here, or inaccessible.
        }
        if (stat) return { top: d, dot, stat };
        if (d === '/') return null;
    }
}

export interface GitDirs {
    top: string;
    common: string;
    linked: boolean;
}

/**
 * The git dirs of the checkout `dir` is in, read from the files rather than
 * by running git, which a checkout an agent can write could turn into code
 * run on the host: { top, common, linked }, or null outside a repo. `top` is
 * the top of the checkout.
 *
 * A linked worktree's `.git` file is the agent's to write, so where it
 * points is trusted only when that is a repo whose own record of the worktree
 * (`<common>/worktrees/<name>/gitdir`), outside the worktree, points back at
 * it. Any other `.git` file, a submodule's included, gives nothing. Nor does a
 * `.git` that is a symlink, which an agent could aim at any directory.
 */
export function gitDirs(dir: string): GitDirs | null {
    const marker = gitMarker(dir);
    if (!marker) return null;
    const { top, dot, stat } = marker;
    if (stat.isDirectory()) return { top, common: dot, linked: false };
    return stat.isFile() ? linkedGitDirs(dot) : null;
}

function linkedGitDirs(dot: string): GitDirs | null {
    try {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(readSmall(dot));
        if (!m) return null;
        const gitdir = realpathSync(resolve(dirname(dot), m[1]));
        const common = realpathSync(resolve(gitdir, readSmall(join(gitdir, 'commondir')).trim()));
        const back = realpathSync(resolve(gitdir, readSmall(join(gitdir, 'gitdir')).trim()));
        if (dirname(gitdir) !== join(common, 'worktrees') || back !== realpathSync(dot)) return null;
        // A worktree in <repo>/.claude/worktrees/<name> has that shape itself,
        // so an agent could pass it off as its own record.
        const top = realpathSync(dirname(dot));
        if (under(gitdir, [top]) || !isGitDir(common)) return null;
        return { top, common, linked: true };
    } catch {
        return null;
    }
}

export interface GitGuard {
    path: string;
    dir: string | null;
}

/**
 * What the host would act on in the checkouts `dirs` are in, and an agent
 * mustn't change: git's hooks, and a linked worktree's `.git` file, which says
 * where its repo is. Each as { path, dir }, `dir` being the git dir that hooks
 * are in, and null for a file. Not those of repos further down.
 */
export function gitGuards(dirs: readonly string[]): GitGuard[] {
    return dirs.flatMap((d) => {
        const git = gitDirs(d);
        if (!git) return [];
        const hooks = { path: join(git.common, 'hooks'), dir: git.common };
        return git.linked ? [hooks, { path: join(git.top, '.git'), dir: null }] : [hooks];
    });
}

/** Make the directory of one of {@link gitGuards} if it isn't there, or an agent could, with hooks of its own. */
export function makeGuarded({ path, dir }: GitGuard): void {
    if (dir && !existsSync(path)) mkdirSync(path, { recursive: true });
}

/**
 * The repo `dir` is in, as the path of its main checkout (of a bare repo, its
 * git dir), so that every worktree of a repo gives the same one. Null outside
 * a repo, where {@link gitDirs} trusts nothing it finds, or when a link leads
 * to `dir`, which an agent could have put there. Runs no git.
 */
export function repoOf(dir: string | null | undefined): string | null {
    try {
        if (!dir || realpathSync(dir) !== dir) return null;
        const git = gitDirs(dir);
        // An empty .git, say, is not a repo.
        if (!git || !isGitDir(git.common)) return null;
        return basename(git.common) === '.git' ? dirname(git.common) : git.common;
    } catch {
        return null; // Gone, or out of reach.
    }
}

/**
 * The checkout that every directory of a project goes by, independent of which
 * Git dirs can be mounted, or null outside a repo: as {@link repoOf}, but a
 * submodule or other checkout with an untrusted .git file can still use the
 * directory containing that marker.
 */
export function checkoutOf(dir: string): string | null {
    const repo = repoOf(dir);
    const marker = repo ? null : gitMarker(dir);
    const project = repo ?? (marker?.stat.isFile() ? marker.top : null);
    // A home-directory repo must not group every project below it together.
    return project && !holdsHome(project) ? project : null;
}

/** Project identity for memory: its checkout, or the directory itself outside a repo. */
export const projectOf = (dir: string): string => checkoutOf(dir) ?? dir;

/** Whether git would take `dir` for a repo's git dir. */
const isGitDir = (dir: string) => existsSync(join(dir, 'HEAD')) && isDir(join(dir, 'objects')) && isDir(join(dir, 'refs'));
