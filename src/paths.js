// Questions about paths that decide what a sandbox mounts.

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const isDir = (p) => {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
};

export const isFile = (p) => {
    try {
        return statSync(p).isFile();
    } catch {
        return false;
    }
};

export const isLink = (p) => lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/** Whether `p` is one of `dirs` or inside one. */
export const under = (p, dirs) => dirs.some((d) => p === d || p.startsWith(d === '/' ? d : `${d}/`));

/** The directories in a REF_DIRS or RW_DIRS setting: split at spaces, or at line breaks if there are any. */
export const splitDirs = (list = '') => list.split(list.includes('\n') ? '\n' : /\s+/).filter(Boolean);

/**
 * What is at the real path `p`, as "<device>:<inode>", or null when `p` leads
 * elsewhere. Both come from one open file, so no swap of `p` can come between.
 */
export function idAt(p) {
    let fd;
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

/** Whether mounting `p`, a real path, would take in the whole home directory, or all of /. */
export const holdsHome = (p) => under(realpathSync(homedir()), [p]);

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
export function gitDirs(dir) {
    for (let d = dir; ; d = dirname(d)) {
        const dot = join(d, '.git');
        let st = null;
        try {
            st = lstatSync(dot);
        } catch {
            // Not here.
        }
        if (st?.isDirectory()) return { top: d, common: dot, linked: false };
        if (st) return st.isFile() ? linkedGitDirs(dot) : null;
        if (d === '/') return null;
    }
}

function linkedGitDirs(dot) {
    try {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, 'utf8'));
        if (!m) return null;
        const gitdir = realpathSync(resolve(dirname(dot), m[1]));
        const common = realpathSync(resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim()));
        const back = realpathSync(resolve(gitdir, readFileSync(join(gitdir, 'gitdir'), 'utf8').trim()));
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

/** Whether git would take `dir` for a repo's git dir. */
const isGitDir = (dir) => existsSync(join(dir, 'HEAD')) && isDir(join(dir, 'objects')) && isDir(join(dir, 'refs'));
