// node login.mjs <claude|codex> prepare <its state dir> <login dir>
// node login.mjs <claude|codex> bridge <its state dir> <login dir> <pid of the launcher> <when that started>
//
// An agent's login in sandboxes, kept the same as the host's.
//
// Claude and Codex renew their login now and then, which ends the old one, and
// replace the file it's in. A mount of that file doesn't let them, and a copy
// for each sandbox would log all but one out. So the sandboxes share a
// directory with nothing but the login and its locks. Claude finds it by
// CLAUDE_SECURESTORAGE_CONFIG_DIR, and Codex by a link in place of its
// auth.json, which it follows.
//
// A bridge outside the sandboxes connects that with the host's state: it
// copies the login to the side that has the older one, and as one side takes a
// lock, takes it on the other. Between sandboxes the lock is exact. The host and
// a sandbox can both get it only when they ask within the moment that takes.
// Codex has no lock for a renewal. It looks at the file again before one, and
// after one that failed.
//
// Every launcher runs a bridge, and the one that has the lock on bridge.lock
// works. Agents can write the login directory, so nothing here follows a link in
// it, and what they broke there is put aside for the next sandbox. They can also
// change the login itself, as the agent's own program does.

import { spawn, spawnSync } from 'node:child_process';
import {
    chmodSync,
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    lutimesSync,
    mkdirSync,
    openSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    rmdirSync,
    unlinkSync,
    watch,
    writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

/**
 * What differs between the agents:
 * - file: what the login is in
 * - none: what the sandboxes have there when nobody is logged in, or null for no file
 * - locks: the names of the locks, which are directories, or null
 * - loggedIn, renewed: whether there is a login in the file, and a number that a later one has higher
 * - same: whether two logins are of one account, so that the later one replaces the other
 */
const KINDS = {
    claude: {
        file: '.credentials.json',
        none: '{}', // Without the file, Claude would look elsewhere.
        locks: /^(\.oauth_refresh|mcp-refresh-[\w.-]+)\.lock$/,
        loggedIn: ({ claudeAiOauth: oauth }) => Boolean(oauth?.accessToken || oauth?.refreshToken),
        renewed: ({ claudeAiOauth: oauth }) => Number(oauth?.expiresAt) || 0,
        same: () => true,
    },
    codex: {
        file: 'auth.json',
        none: null,
        locks: null,
        // Tokens, an API key, or one of several others.
        loggedIn: (all) => Object.entries(all).some(([name, value]) => value && name !== 'auth_mode' && name !== 'last_refresh'),
        renewed: ({ last_refresh: at }) => Date.parse(at) || 0,
        same: (a, b) => Boolean(a.tokens?.account_id) && a.tokens.account_id === b.tokens?.account_id,
    },
};
const MAX_BYTES = 1 << 20;
const MAX_LOCKS = 32;
// Claude takes a lock over that nobody has touched for so long (2.1.358: more
// than 30 s, less than 65).
const STALE_MS = 60_000;
// How a lock of ours differs from Claude's, for the next bridge to know it by.
const OURS = 0o500;
// Also without a sign that something changed: a watch can miss it, or not work.
const EVERY_MS = 1000;

const parse = (text) => {
    try {
        const all = JSON.parse(text);
        return all && typeof all === 'object' && !Array.isArray(all) ? all : null;
    } catch {
        return null;
    }
};

/** What a side has: { text, all, login, renewed }, or null when it can't be used, such as a file caught half written. */
function read(kind, dir) {
    let fd;
    try {
        fd = openSync(join(dir, kind.file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(fd);
        if (!stat.isFile()) return { text: '' };
        if (stat.size > MAX_BYTES) return null;
        const text = readFileSync(fd, 'utf8');
        const all = parse(text);
        return all && { text, all, login: kind.loggedIn(all), renewed: kind.renewed(all) };
    } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ELOOP') return { text: '' };
        if (e.code === 'EACCES') return null;
        throw e;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

function write(kind, dir, text) {
    const file = join(dir, kind.file);
    if (text === null) return void rmSync(file, { force: true });
    // A name of its own: one left behind must not be in the way of the next.
    const tmp = `${file}.tmp.${randomBytes(6).toString('hex')}`;
    try {
        writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
        renameSync(tmp, file);
    } catch (e) {
        try {
            unlinkSync(tmp);
        } catch {
            // Not made.
        }
        throw e;
    }
}

const isOurs = (stat) => (stat.mode & 0o777) === OURS;
const statOf = (path) => lstatSync(path, { throwIfNoEntry: false });
const attempt = (step) => {
    try {
        return step();
    } catch {
        // Something changed as we looked, or there's no room: there is a next time.
        return undefined;
    }
};

/** Connects the host's directory `host` with the sandboxes' `box`. */
export class Bridge {
    #kind;
    #sides;
    #last; // What both had when they were last the same.
    #ours = new Map(); // lock -> { at, from, ino, touched }: ours is at `at`, for the one at `from`
    #broken; // The login file that couldn't be used, when last looked.

    constructor(host, box, name) {
        this.#kind = KINDS[name];
        this.#sides = { host, box };
    }

    /** Bring the older login up to date. Whether both sides have the same now. */
    copy() {
        const [host, box] = [read(this.#kind, this.#sides.host), read(this.#kind, this.#sides.box)];
        if (!host || !box) return false;
        // What the sandboxes have when the host has `text`.
        const given = (text) => text || this.#kind.none;
        if ((box.text || null) !== given(host.text)) {
            if (this.#boxIsNewer(host, box)) {
                write(this.#kind, this.#sides.host, box.text);
                host.text = box.text;
            } else write(this.#kind, this.#sides.box, given(host.text));
        }
        this.#last = { host: host.text, box: given(host.text) };
        return true;
    }

    #boxIsNewer(host, box) {
        // Of a login that's gone, only the host's counts: a sandbox loses its
        // own when a renewal fails, also if another's has worked.
        if (!box.text || box.text === this.#last?.box || (host.login && !box.login)) return false;
        if (host.text === this.#last?.host) return true;
        // Both changed, or we have just started: then the host may have logged
        // out since, and otherwise the last to renew has the login that works.
        // The file goes as a whole, so an MCP server's login that the other
        // side got in that same moment is lost.
        return host.login ? this.#kind.same(host.all, box.all) && box.renewed > host.renewed : this.#last !== undefined;
    }

    /**
     * What one side has locked, lock on the other too, as old as it is there, so
     * that a dead process's lock can be taken over on both. Returns our locks
     * whose original is gone.
     */
    #lock() {
        if (!this.#kind.locks) return [];
        const { host, box } = this.#sides;
        const names = new Set([host, box].flatMap((d) => attempt(() => readdirSync(d)) ?? []).filter((n) => this.#kind.locks.test(n)));
        for (const name of this.#ours.keys()) names.add(name);
        const gone = [];
        for (const name of names)
            attempt(() => {
                const [inHost, inBox] = [host, box].map((d) => statOf(join(d, name))).map((s) => (s?.isDirectory() ? s : null));
                let ours = this.#ours.get(name);
                // Claude took it over, and it is the original now.
                const there = ours && (ours.at === host ? inHost : inBox);
                if (there && !(there.ino === ours.ino && isOurs(there))) {
                    this.#ours.delete(name);
                    ours = undefined;
                }
                if (!ours) {
                    // One that a bridge before us left?
                    const at = [
                        [host, inHost],
                        [box, inBox],
                    ].find(([, s]) => s && isOurs(s));
                    if (at) this.#ours.set(name, (ours = { at: at[0], from: at[0] === host ? box : host, ino: at[1].ino, touched: at[1].mtimeMs }));
                }
                if (ours) {
                    const from = ours.from === host ? inHost : inBox;
                    if (!from) gone.push(name);
                    else if (!(ours.at === host ? inHost : inBox)) this.#take(name, ours.from, ours.at, from);
                    else if (from.mtimeMs !== ours.touched) this.#touch(name, ours, from);
                } else if (this.#ours.size < MAX_LOCKS) {
                    const [held, other] = [inHost, inBox].map((s) => s && Math.abs(Date.now() - s.mtimeMs) < STALE_MS);
                    if (!held === !other) return;
                    const [from, at] = held ? [host, box] : [box, host];
                    // A dead process's there: another could take it over.
                    if (held ? inBox : inHost) rmdirSync(join(at, name));
                    this.#take(name, from, at, held ? inHost : inBox);
                }
            });
        return gone;
    }

    #take(name, from, at, original) {
        this.#ours.delete(name);
        mkdirSync(join(at, name), { mode: OURS });
        const ours = { at, from, ino: statOf(join(at, name)).ino };
        this.#ours.set(name, ours);
        this.#touch(name, ours, original);
    }

    #touch(name, ours, { mtimeMs }) {
        // Not in the future: that would never be old.
        const time = Math.min(mtimeMs, Date.now()) / 1000;
        lutimesSync(join(ours.at, name), time, time);
        ours.touched = mtimeMs;
    }

    #release(name) {
        const { at, ino } = this.#ours.get(name);
        this.#ours.delete(name);
        const there = statOf(join(at, name));
        if (there?.ino === ino && isOurs(there)) rmdirSync(join(at, name));
    }

    /**
     * Locks first, as another may ask for one now. Who waits for a lock looks at
     * the login as soon as that is gone, so it goes only once the login is there.
     */
    sync() {
        const gone = this.#lock();
        if (attempt(() => this.copy())) for (const name of gone) attempt(() => this.#release(name));
    }

    /**
     * Put aside what keeps the sandboxes from having a login or a lock: only an
     * agent leaves such things. A login file may be half written, so unless
     * `now`, that is one we have seen before.
     */
    repair({ now = false } = {}) {
        const { box } = this.#sides;
        const aside = (path) => renameSync(path, `${path}.bad-${randomBytes(6).toString('hex')}`);
        attempt(() => {
            const file = statOf(join(box, this.#kind.file));
            const broken = file && (!file.isFile() || !read(this.#kind, box)) ? `${file.ino} ${file.mtimeMs}` : undefined;
            if (broken && (now || broken === this.#broken)) aside(join(box, this.#kind.file));
            this.#broken = broken;
        });
        if (!this.#kind.locks) return;
        for (const name of attempt(() => readdirSync(box)) ?? []) if (name.endsWith('.lock')) this.#repairLock(join(box, name), aside);
    }

    /** One that the agent can't take over when it is old. */
    #repairLock(path, aside) {
        attempt(() => {
            const lock = statOf(path);
            if (!lock) return;
            const age = Date.now() - lock.mtimeMs;
            const stuck = () => attempt(() => readdirSync(path).length === 0) !== true;
            if (!lock.isDirectory() || age < -STALE_MS || (age > STALE_MS && stuck())) aside(path);
        });
    }

    /** What else must be in order: Claude also puts a lock beside the login directory. */
    repairBeside(path) {
        if (!this.#kind.locks) return;
        this.#repairLock(path, (p) => renameSync(p, `${p}.bad-${randomBytes(6).toString('hex')}`));
    }
}

/** Beside what the sandboxes have, so that no agent can hold it. */
const openLock = (box) => openSync(`${dirname(box)}.bridge.lock`, 'a', 0o600);
const flock = (fd, ...opts) => ['flock', [...opts, '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }];

/** Make `box`, with the host's login in it. To be called before a sandbox starts. */
export function prepare(host, box, name) {
    // Each is a mount in a sandbox, so an agent can't have replaced it, but it
    // can have changed its mode.
    for (const dir of [dirname(box), box]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
    }
    const fd = openLock(box);
    // Taken: another sandbox's bridge copies, but what it would only repair in
    // a while, this sandbox needs now.
    const alone = spawnSync(...flock(fd, '-n', '-E', '75')).status !== 75;
    const bridge = new Bridge(host, box, name);
    bridge.repairBeside(`${box}.lock`);
    bridge.repair({ now: true });
    if (alone || !statOf(join(box, KINDS[name].file))) bridge.copy();
    closeSync(fd);
}

/** Bridge `host` and `box`, as soon as no other process does. Returns what to call when the sandbox has ended. */
export function keepLogin(host, box, name) {
    const fd = openLock(box);
    // Agents can write in it: this one stays the one we opened.
    const dir = openSync(box, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    let [bridge, timer, soon, watches] = [null, null, null, []];
    const start = () => {
        const sides = [host, `/proc/self/fd/${dir}`];
        bridge = new Bridge(...sides, name);
        // What we do is a change too, and an agent can make any number of them:
        // in a timer, so that others get their turn.
        const changed = () =>
            (soon ??= setTimeout(() => {
                soon = null;
                bridge.sync();
            }, 1));
        watches = sides.map((side) => attempt(() => watch(side, changed).on('error', () => {}))).filter(Boolean);
        timer = setInterval(() => {
            attempt(() => chmodSync(sides[1], 0o700));
            bridge.repair();
            bridge.repairBeside(`${box}.lock`);
            bridge.sync();
        }, EVERY_MS);
        bridge.sync();
    };
    const waiting = spawn(...flock(fd));
    // Also when flock is missing or can't lock there: then there may be two at
    // once, which know each other's locks.
    waiting.on('error', start);
    waiting.on('exit', start);
    return () => {
        waiting.removeAllListeners('exit');
        waiting.kill();
        clearInterval(timer);
        clearTimeout(soon);
        for (const w of watches) w.close();
        // Of a lock still held, ours stays: the next bridge sees to it, or it gets old.
        bridge?.sync();
        closeSync(dir);
        closeSync(fd);
    };
}

/** When process `pid` started, or undefined once it has ended. */
function startOf(pid) {
    const fields = attempt(() => readFileSync(`/proc/${pid}/stat`, 'utf8'))
        ?.replace(/^.*\) /s, '')
        .split(' ');
    return fields && fields[0] !== 'Z' ? fields[19] : undefined;
}

if (process.argv[1] && basename(process.argv[1]) === 'login.mjs') {
    const [name, mode, host, box, launcher, started] = process.argv.slice(2);
    if (mode === 'prepare') {
        try {
            prepare(host, box, name);
        } catch (e) {
            console.error(`The login of ${name} can't be shared with the sandbox: ${e.message}`);
            process.exitCode = 1;
        }
    } else {
        const stop = keepLogin(host, box, name);
        // agent-sandbox.sh becomes bwrap, with the same pid.
        const check = setInterval(() => {
            if (startOf(launcher) === started) return;
            clearInterval(check);
            stop();
        }, 500);
    }
}
