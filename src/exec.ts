import { execFile, spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

export interface RunOptions {
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeout?: number;
}

/** A command ran and failed. One that couldn't be run, or was cut off, gives a plain Error. */
export class CommandError extends Error {
    constructor(
        message: string,
        /** Its exit status, null when a signal ended it. */
        readonly status: number | null,
        /** What it printed. */
        readonly stdout?: string,
    ) {
        super(message);
    }
}

/**
 * Run a command and return its stdout. Throws with the command's stderr when
 * it fails. No shell: args are passed as they are.
 */
export function run(cmd: string, args: readonly string[], { env, input, timeout = 30_000 }: RunOptions = {}): string {
    const r = spawnSync(cmd, args, {
        encoding: 'utf8',
        env: env ?? process.env,
        input,
        timeout,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
    if (r.status !== 0) {
        throw new CommandError(`${cmd} ${args[0] ?? ''} exited ${r.status}: ${(r.stderr || r.stdout).trim()}`, r.status, r.stdout);
    }
    return r.stdout;
}

/** As {@link run}, without blocking meanwhile. */
export const runAsync = (cmd: string, args: readonly string[], { env, input, timeout = 30_000 }: RunOptions = {}): Promise<string> =>
    new Promise((resolve, reject) => {
        const child = execFile(cmd, args, { encoding: 'utf8', env: env ?? process.env, timeout, maxBuffer: Infinity }, (error, stdout, stderr) => {
            if (!error) return resolve(stdout);
            if (typeof error.code !== 'number') return reject(new Error(`${cmd}: ${error.killed ? `no answer in ${timeout / 1000}s` : error.message}`));
            reject(new CommandError(`${cmd} ${args[0] ?? ''} exited ${error.code}: ${(stderr || stdout).trim()}`, error.code, stdout));
        });
        child.stdin?.on('error', () => {}); // It exited without reading it.
        child.stdin?.end(input ?? '');
    });

/** Quote an argument for a POSIX shell. */
export const shq = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

/** Lines of JSON, one value each. */
export const jsonLines = (out: string): unknown[] =>
    out
        .split('\n')
        .filter((l) => l.trim())
        .map((l): unknown => JSON.parse(l));

export function onPath(name: string, path = ''): string | null {
    for (const dir of path.split(delimiter)) {
        if (!dir) continue;
        const file = join(dir, name);
        try {
            accessSync(file, constants.X_OK);
            return file;
        } catch {
            // Not here.
        }
    }
    return null;
}
