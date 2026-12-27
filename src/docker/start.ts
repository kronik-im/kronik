// Starts the Docker proxy of a sandboxed agent, on the host, as a process of
// its own: the relay waits on other commands for seconds at a time, which
// would hold up a container's output, and may be restarted under a build. It
// ends when the agent does.

import { spawn } from 'node:child_process';
import { mkdirSync, openSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeDir, stateDir } from '../config.js';
import { isObject, messageOf } from '../json.js';
import { askDaemon, serveDocker, type ProxySpec } from './proxy.js';
import { MIN_API } from './policy.js';

const PARENT_CHECK_MS = 2_000;

/** Where an agent's Docker socket is. Its directory is what a sandbox mounts. No account's name starts with a dot, so none has the parent as its own. */
export const dockerSocketPath = (account: string): string => join(runtimeDir(), '.docker', account, 'docker.sock');

/** The daemon's socket: DOCKER_SOCK, or where it usually is. Throws when there is none. */
export function daemonSocket(env: NodeJS.ProcessEnv): string {
    const isSocket = (p: string) => statSync(p, { throwIfNoEntry: false })?.isSocket() ?? false;
    const socket = env.DOCKER_SOCK || ['/var/run/docker.sock', '/run/docker.sock'].find(isSocket);
    if (!socket || !isSocket(socket)) throw new Error('docker is allowed, but no docker socket was found (set DOCKER_SOCK=/path)');
    return socket;
}

/**
 * Serve an agent's Docker socket for as long as this process lives, whatever
 * program it goes on to be. Resolves once the socket is there, to a warning for the user or an empty string.
 */
export function startDockerProxy(spec: ProxySpec): Promise<string> {
    const logFile = join(stateDir(), 'docker', `${spec.account}.log`);
    mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), JSON.stringify({ ...spec, parent: process.pid })], {
        // Out of reach of the terminal's ctrl+c.
        detached: true,
        cwd: '/',
        stdio: ['ignore', 'pipe', openSync(logFile, 'w', 0o600)],
    });
    return new Promise((resolve, reject) => {
        const failed = (why: string) => reject(new Error(`the Docker proxy didn't start (${why}); see ${logFile}`));
        child.once('error', (e) => failed(e.message));
        child.once('exit', (code) => failed(`exit ${code}`));
        child.stdout?.once('data', (line: Buffer) => {
            child.removeAllListeners('exit');
            child.stdout?.destroy();
            child.unref();
            resolve(JSON.parse(line.toString()).warning);
        });
    });
}

async function warningFor(upstream: string): Promise<string> {
    try {
        const { status, body } = await askDaemon(upstream)('GET', '/version');
        const version = isObject(body) && typeof body.ApiVersion === 'string' ? body.ApiVersion : '';
        const minor = Number(/^1\.(\d+)$/.exec(version)?.[1]);
        if (status !== 200 || !minor) return `the Docker daemon answered ${status}, so Docker may not work in the sandbox`;
        return minor < MIN_API ? `Docker in the sandbox needs Docker 26 or later (API 1.${MIN_API}), and the daemon has API ${version}` : '';
    } catch (e) {
        return `the Docker daemon can't be reached (${messageOf(e)}), so Docker won't work in the sandbox`;
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const { parent, ...spec }: ProxySpec & { parent: number } = JSON.parse(process.argv[2]); // From startDockerProxy().
    // The socket stays: another proxy may have put its own there since.
    setInterval(() => process.ppid === parent || process.exit(0), PARENT_CHECK_MS);
    const log = (line: string) => console.error(`${new Date().toISOString()} ${line}`);
    await serveDocker({ ...spec, path: dockerSocketPath(spec.account), log });
    const slow = new Promise((resolve) => setTimeout(resolve, 5_000, "the Docker daemon doesn't answer"));
    process.stdout.write(`${JSON.stringify({ warning: await Promise.race([warningFor(spec.upstream), slow]) })}\n`);
}
