// The processes on this machine, as `ps` lists them on Linux and macOS.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

export interface Process {
    parent: number;
    /** Suspended, as with Ctrl-Z. */
    stopped: boolean;
    /** When it started, in ms, up to a second late. */
    since: number;
    /** The name of its program, as it was started or calls itself: "bash" for a script. */
    program: string;
}

const HARNESSES = ['claude', 'codex', 'opencode', 'crush'];

/** The program of a command line. Claude's own installer names it by its version. */
const programOf = (command: string): string => (/\/claude\/versions\/[^/]+$/.test(command) ? 'claude' : basename(command).replace(/^\./, ''));

/** How long a process has run, in seconds, from ps's [[days-]hours:]minutes:seconds. */
function seconds(etime: string): number {
    const [clock, days = '0'] = etime.split('-').reverse();
    return clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86_400;
}

/** Every process by its pid, without those that ended. Throws when ps can't say. */
export function processes(): Map<number, Process> {
    const out = spawnSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,stat=,etime=,args='], { encoding: 'utf8', maxBuffer: Infinity });
    const now = Date.now();
    const all = new Map<number, Process>();
    if (out.error || out.status !== 0) throw new Error(`ps can't list the processes: ${out.error?.message ?? out.stderr.trim()}`);
    for (const line of out.stdout.trim().split('\n')) {
        const [pid, parent, stat = '', etime = '', command = ''] = line.trim().split(/\s+/);
        if (stat.startsWith('Z')) continue;
        all.set(Number(pid), { parent: Number(parent), stopped: stat.startsWith('T'), since: now - seconds(etime) * 1000, program: programOf(command) });
    }
    return all;
}

/**
 * What tells a process from a later one with the same pid, also after a reboot,
 * or null when there is none. Not a time by the clock, which may be set.
 */
export function startOf(pid: number): string | null {
    try {
        if (process.platform !== 'linux') {
            const out = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
            return out.stdout?.trim() || null;
        }
        // The program's name, in brackets, may have spaces and brackets in it.
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
        return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()} ${ticks}`;
    } catch {
        return null;
    }
}

/**
 * The harness that runs under `shell` and that `pid` descends from, or null:
 * the outermost, if one started another. Not a launcher's script, even one
 * called "claude", which may be about to start it in a sandbox.
 */
export function harnessAbove(pid: number, shell: number, all: ReadonlyMap<number, Process>): number | null {
    let found: number | null = null;
    for (let p = all.get(pid); p; pid = p.parent, p = all.get(pid)) {
        if (HARNESSES.includes(p.program)) found = pid;
        if (pid === shell) return found;
    }
    return null;
}
