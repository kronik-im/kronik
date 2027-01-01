// What a sandboxed Claude Code is doing, by its own account of it.
//
// Claude writes its status to ~/.claude/sessions/<pid>.json. In the sandbox that
// directory is one the launch has to itself, which no other agent has:
// claude-status/<account>/<launcher> in Kronik's state. `claude agents --json`
// is the documented way to read it, but lists only sessions of its own pid
// namespace. The format isn't documented, so whatever we don't know means
// "can't tell".
//
// <launcher> is the pid of the process that launched the sandbox and when that
// started. A killed Claude leaves its file behind, but once its launcher has
// ended, so has the agent. An account can have several launches at once, when
// one is suspended and another started in the same pane.

import { mkdirSync, opendirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stateDir } from './config.js';
import { isObject } from './json.js';
import { isLink, readSmall } from './paths.js';

export type ClaudeStatus =
    | { state: 'busy' | 'idle' }
    /** On the user: `waitingFor` is Claude's word for what, such as "permission prompt", or null. */
    | { state: 'waiting'; waitingFor: string | null };

const MAX_STATUS_FILE = 64 * 1024;
// The agent can write there, so what we read is limited: the directory's
// entries, and the length of what Claude waits for.
const MAX_ENTRIES = 1000;
const MAX_WAITING_FOR = 100;

const dirOf = (account: string): string => join(stateDir(), 'claude-status', encodeURIComponent(account));

/** What /proc says of a process, or null when it has ended, or where there is no /proc. */
function processAt(pid: number | string): { started: string; stopped: boolean } | null {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        // After the name, which may have anything in it: the state, and the start in the 22nd field.
        const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
        return 'ZX'.includes(fields[0]) ? null : { started: fields[19], stopped: fields[0] === 'T' };
    } catch {
        return null;
    }
}

/** The launches of `account` that left a directory, the newest first, each with its process if that still runs. */
function launches(account: string): { dir: string; process: ReturnType<typeof processAt> }[] {
    let names: string[] = [];
    try {
        names = readdirSync(dirOf(account));
    } catch {
        // None yet.
    }
    return names
        .filter((name) => /^\d+-\d+$/.test(name))
        .map((name) => ({ name, pid: name.split('-')[0], started: name.split('-')[1] }))
        .sort((a, b) => Number(b.started) - Number(a.started))
        .map(({ name, pid, started }) => {
            const process = processAt(pid);
            return { dir: join(dirOf(account), name), process: process?.started === started ? process : null };
        });
}

/**
 * A new status directory for the Claude that this process launches as `account`,
 * which has to end when Claude does. Null where there is no /proc to tell that by.
 */
export function newStatusDir(account: string): string | null {
    const self = processAt(process.pid);
    if (!self) return null;
    // An agent can make a link there if the user has given it Kronik's state, and what it leads to would be cleared.
    for (const dir of [dirname(dirOf(account)), dirOf(account)]) if (isLink(dir)) throw new Error(`Claude's status directory ${dir} is a symlink`);
    for (const { dir, process } of launches(account)) {
        if (process) continue;
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch {
            // An agent can leave there what won't go. It's in nobody's way.
        }
    }
    const dir = join(dirOf(account), `${process.pid}-${self.started}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
}

/**
 * What the sandboxed Claude running as `account` is doing, or null when we
 * can't tell: never take that for idle. A suspended one gives null, but for one
 * case: in a terminal session of its own (always with the srt backend, with
 * bwrap on kernels that allow TIOCSTI), the first ctrl+z stops Claude and not
 * its launcher, so until the second this is still what Claude wrote last, which
 * may be idle.
 */
export function claudeStatus(account: string): ClaudeStatus | null {
    const launch = launches(account).find(({ process }) => process && !process.stopped);
    if (!launch) return null;
    try {
        const file = statusFile(launch.dir);
        return file ? parse(JSON.parse(readSmall(file, { max: MAX_STATUS_FILE, follow: false }))) : null;
    } catch {
        return null; // Gone, half written, or not a file of Claude's.
    }
}

/** The agent's own: a Claude that it runs itself writes there too, and has a later pid. */
function statusFile(dir: string): string | null {
    let first = Infinity;
    const entries = opendirSync(dir);
    try {
        for (let n = 0, entry = entries.readSync(); entry; entry = entries.readSync()) {
            if (++n > MAX_ENTRIES) return null;
            if (/^\d+\.json$/.test(entry.name)) first = Math.min(first, parseInt(entry.name, 10));
        }
    } finally {
        entries.closeSync();
    }
    return first === Infinity ? null : join(dir, `${first}.json`);
}

function parse(x: unknown): ClaudeStatus | null {
    if (!isObject(x)) return null;
    switch (x.status) {
        case 'busy':
            return { state: 'busy' };
        case 'idle':
        case 'shell': // Idle, with a command running in the background.
            return { state: 'idle' };
        case 'waiting': {
            const what = x.waitingFor;
            const fit = typeof what === 'string' && what.length <= MAX_WAITING_FOR && !/\p{C}/u.test(what);
            return { state: 'waiting', waitingFor: fit ? what : null };
        }
        default:
            return null;
    }
}
