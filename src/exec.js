import { execFile, spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * Run a command and return its stdout. Throws with the command's stderr when
 * it fails. No shell: args are passed as they are.
 */
export function run(cmd, args, { env, input, timeout = 30_000 } = {}) {
    const r = spawnSync(cmd, args, {
        encoding: 'utf8',
        env: env ?? process.env,
        input,
        timeout,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
    if (r.status !== 0) {
        const err = new Error(`${cmd} ${args[0] ?? ''} exited ${r.status}: ${(r.stderr || r.stdout).trim()}`);
        err.status = r.status;
        throw err;
    }
    return r.stdout;
}

/** As {@link run}, without blocking meanwhile. A failure has the command's stdout too. */
export const runAsync = (cmd, args, { env, input, timeout = 30_000 } = {}) =>
    new Promise((resolve, reject) => {
        const child = execFile(cmd, args, { encoding: 'utf8', env: env ?? process.env, timeout, maxBuffer: Infinity }, (error, stdout, stderr) => {
            if (!error) return resolve(stdout);
            if (typeof error.code !== 'number') return reject(new Error(`${cmd}: ${error.killed ? `no answer in ${timeout / 1000}s` : error.message}`));
            const err = new Error(`${cmd} ${args[0] ?? ''} exited ${error.code}: ${(stderr || stdout).trim()}`);
            err.status = error.code;
            err.stdout = stdout;
            reject(err);
        });
        child.stdin.on('error', () => {}); // It exited without reading it.
        child.stdin.end(input ?? '');
    });

/** Lines of JSON, one object each. */
export const jsonLines = (out) =>
    out
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));

export function onPath(name, path = '') {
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
