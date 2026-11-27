import { spawnSync } from 'node:child_process';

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

/** Lines of JSON, one object each. */
export const jsonLines = (out) =>
    out
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
