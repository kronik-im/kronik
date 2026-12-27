// What a sandbox may reach, said without naming a backend: which paths are
// read-only, writable or private, and what the sandbox's own home and /run get
// put in them. `filesystem()` turns it into Sandbox Runtime's configuration.
//
// Everything not granted is hidden. The nearest grant at or above a path
// decides for it, however deep grants nest: a writable worktree in a read-only
// checkout in a writable projects directory is all three.
//
// SRT mounts no path at another one. Nothing here needs it to: the hidden home
// is an empty directory in memory that the sandbox can write, so a file goes
// there as a copy, and a directory or socket as a link to its real path. Both
// are made inside, before the agent starts (see launch.js).

import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { FilesystemConfig } from '@anthropic-ai/sandbox-runtime';
import { holdsHome, isDir, under } from '../paths.js';

/** Read-only, writable, or an empty directory of the sandbox's own. */
type Mode = 'ro' | 'rw' | 'private';

const real = (p: string): string | null => {
    try {
        return realpathSync(p);
    } catch {
        return null;
    }
};

export class Policy {
    #modes = new Map<string, Mode>(); // by real path
    #protected = new Set<string>();
    links = new Map<string, string>(); // path in the sandbox -> real path
    needed = new Set<string>(); // those of the links the agent can't do without
    copies = new Map<string, string | Buffer>(); // path in the sandbox -> contents
    env: Record<string, string> = {};
    path: string[] = [];
    nestedNamespaces = false;
    #pinned: Set<string>;

    /** `pinned` are real paths that must not have become links to others since (SANDBOX_PINNED). */
    constructor(pinned: readonly string[] = []) {
        this.#pinned = new Set(pinned);
    }

    #resolve(what: string, p: string): string {
        const path = real(p);
        if (!path) throw new Error(`${what} not found: ${p}`);
        if (this.#pinned.has(p) && path !== p) throw new Error(`${what} has moved: ${p} now leads to ${path}`);
        if (holdsHome(path)) throw new Error(`${what} is too broad: ${path}`);
        // One asked for through a link is there under that name too.
        const given = resolve(p);
        if (given !== path) this.links.set(given, path);
        return path;
    }

    /** Make `p` read-only. With `protect`, asking for it writable is an error. */
    readOnly(p: string, what = 'directory', { protect = false } = {}): string {
        const path = this.#resolve(what, p);
        if (protect) this.#protected.add(path);
        this.#modes.set(path, 'ro');
        return path;
    }

    writable(p: string, what = 'directory'): string {
        const path = this.#resolve(what, p);
        if (this.#protected.has(path)) throw new Error(`${what} conflicts with a protected read-only path: ${path}`);
        this.#modes.set(path, 'rw');
        return path;
    }

    /** Let the agent read `p`, if it's there and no grant covers it already. */
    readable(p: string): string | null {
        const path = real(p);
        if (!path || holdsHome(path) || this.hasHosts(path)) return path;
        this.#modes.set(path, 'ro');
        return path;
    }

    /** An empty directory of the sandbox's own over `p`, gone when it ends. What is granted in it is there. */
    private(p: string, what = 'directory'): void {
        const path = this.#resolve(what, p);
        if (this.#protected.has(path)) throw new Error(`${what} conflicts with a protected read-only path: ${path}`);
        this.#modes.set(path, 'private');
    }

    /** The mode asked for at the real path `path` itself, or undefined. */
    granted(path: string): Mode | undefined {
        return this.#modes.get(path);
    }

    /** Whether the sandbox has something of the host's at `path`, rather than nothing or a directory of its own. */
    hasHosts(path: string): boolean {
        const mode = this.modeOf(path);
        return mode !== null && mode !== 'private';
    }

    #nearest(path: string): string | null {
        for (let d = path; ; d = dirname(d)) {
            if (this.#modes.has(d)) return d;
            if (d === '/') return null;
        }
    }

    /** What a real path is in the sandbox, or null when it's hidden. */
    modeOf(path: string): Mode | null {
        const at = this.#nearest(path);
        return at === null ? null : (this.#modes.get(at) ?? null);
    }

    /** The host's paths granted that are pinned, a pinned git dir's hooks, or inside the pinned workspace. */
    pinnedGrants(): string[] {
        const [workspace] = this.#pinned;
        if (!workspace) return [];
        const hooks = (p: string) => basename(p) === 'hooks' && this.#pinned.has(dirname(p));
        return [...this.#modes.keys()].filter((p) => this.hasHosts(p)).filter((p) => this.#pinned.has(p) || hooks(p) || under(p, [workspace]));
    }

    /** A grant below `path`, which makes it a directory in the sandbox, or undefined. */
    grantBelow(path: string): string | undefined {
        return [...this.#modes.keys()].find((p) => p !== path && under(p, [path]));
    }

    /** SRT's `filesystem` configuration. */
    filesystem(): FilesystemConfig {
        const denyRead = ['/', '/sys'];
        const [allowRead, allowWrite, denyWrite]: string[][] = [[], [], []];
        for (const [path, mode] of this.#modes) {
            if (mode === 'private') {
                denyRead.push(path);
                continue;
            }
            const around = path === '/' ? null : this.modeOf(dirname(path));
            if (!isDir(path)) {
                if (mode === 'rw' && around === 'ro') throw new Error(`a writable file in a read-only directory can't be set up: ${path}`);
                if (mode === 'ro' && around === 'rw') denyWrite.push(path);
            } else if (around) {
                // SRT mounts what it allows in no useful order, but its read
                // denies outermost first, each with what is allowed inside
                // it mounted again. A deny of the directory itself therefore
                // puts this grant on top of the one around it.
                denyRead.push(path);
            }
            (mode === 'rw' ? allowWrite : allowRead).push(path);
        }
        // Names, never patterns.
        const names = (list: string[]) => list.map((path) => ({ path, literal: true as const }));
        return { denyRead: names(denyRead), allowRead: names(allowRead), allowWrite: names(allowWrite), denyWrite: names(denyWrite) };
    }
}

/** An agent's launch, as what adds to its sandbox takes it. */
export interface Launch {
    policy: Policy;
    env: NodeJS.ProcessEnv;
    home: string;
    /** The directory for what is kept between launches. */
    cache: string;
    workspace: string;
    warn: (message: string) => void;
}

/** The system directories every sandbox reads. */
export function grantSystem(policy: Policy): void {
    for (const dir of ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc/resolv.conf']) {
        // On a usr-merged system most are links, which stay visible as they are.
        if (existsSync(dir)) policy.readable(dir);
    }
}
