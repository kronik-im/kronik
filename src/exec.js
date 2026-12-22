import { execFile, spawnSync } from 'node:child_process';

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

/** As {@link run}, without blocking meanwhile. */
export function runAsync(cmd, args, { env, timeout = 30_000 } = {}) {
    return new Promise((resolve, reject) => {
        const child = execFile(cmd, args, { encoding: 'utf8', env: env ?? process.env, timeout, maxBuffer: Infinity }, (e, stdout, stderr) => {
            if (!e) return resolve(stdout);
            if (typeof e.code !== 'number') return reject(new Error(`${cmd}: ${e.killed ? 'timed out' : e.message}`));
            const err = new Error(`${cmd} ${args[0] ?? ''} exited ${e.code}: ${(stderr || stdout).trim()}`);
            err.status = e.code;
            reject(err);
        });
        child.stdin?.end();
    });
}

/** Lines of JSON, one object each. */
export const jsonLines = (out) =>
    out
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
