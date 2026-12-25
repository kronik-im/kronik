#!/usr/bin/env node
// EXPERIMENT (#57), not part of Kronik: a rootless Docker daemon for one agent,
// which sees only what the agent's sandbox sees.
//
//   daemon.mjs up <name> <workspace> [writable-dir...]   start it, print its socket
//   daemon.mjs run <name> <workspace> [writable-dir...] -- <command...>
//                                    run a command in the agent's sandbox, with that socket
//   daemon.mjs down <name>           stop it, keep its images and volumes
//   daemon.mjs clean <name>          stop it and delete everything it made
//
// Three user namespaces, outermost first:
//
//   1. rootlesskit, on the host. The only step that needs setuid newuidmap: it
//      gives us the user's uid as 0 and the user's subordinate uids above it.
//   2. bwrap, with the mounts Sandbox Runtime would make for the agent. It makes
//      no user namespace, and keeps its capabilities for step 3.
//   3. rootlesskit again, as Docker's dockerd-rootless.sh uses it, which makes
//      another user namespace. The kernel locks the mounts of 2 in there. In one namespace with
//      them, `docker run --privileged` could remount the git hooks writable.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { SandboxManager as SRT } from '@anthropic-ai/sandbox-runtime';
import { gitDirs, under } from '../../src/paths.js';
import { Policy, grantSystem } from '../../src/srt/policy.js';
import { onPath, protectGit } from '../../src/srt/host.js';

const START_MS = 40_000;
const NET = process.env.ROOTLESS_NET || (onPath('slirp4netns') ? 'slirp4netns' : 'gvisor-tap-vsock');
const MTU = Number(process.env.ROOTLESS_MTU || 1500);
const quote = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
const need = (name) => onPath(name) ?? fail(`${name} is not on PATH`);
const fail = (message) => {
    console.error(`daemon.mjs: ${message}`);
    process.exit(1);
};

const [command, name, ...rest] = process.argv.slice(2);
if (!['up', 'run', 'down', 'clean'].includes(command) || !/^[a-z0-9][a-z0-9-]*$/.test(name ?? '')) fail('usage: see the top of this file');

const split = rest.indexOf('--');
// Resolved once, here: view() changes the working directory.
const dirs = (split < 0 ? rest : rest.slice(0, split)).map((d) => realpathSync(d));
if (['up', 'run'].includes(command) && !dirs.length) fail('no workspace given');

const given = join(process.env.KRONIK_ROOTLESS_HOME || join(homedir(), '.local/state/kronik/rootless-docker'), name);
mkdirSync(given, { recursive: true, mode: 0o700 });
const base = realpathSync(given);
const at = { data: join(base, 'data'), run: join(base, 'run'), sock: join(base, 'run/docker.sock'), pid: join(base, 'pid'), log: join(base, 'log'), subid: join(base, 'subid'), outer: join(base, 'outer') };

/** What the daemon and the agent's command get of the environment, which may hold the user's tokens. */
const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LANG', 'TERM'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));

/** The bwrap command for the sandbox's view of `dirs`, all writable but for their git hooks. */
async function view(extra, inner) {
    const policy = new Policy();
    grantSystem(policy);
    for (const d of dirs) policy.writable(d);
    protectGit(policy, dirs);
    for (const d of extra) policy.writable(d);
    process.chdir('/usr'); // See wrap() in src/srt/launch.js.
    SRT.updateConfig({
        network: { allowAllUnixSockets: true },
        filesystem: policy.filesystem(),
        credentials: { files: [{ path: '/tmp/claude', mode: 'deny' }], envVars: [] },
        allowNestedUserNamespaces: command === 'up',
        bwrapPath: realpathSync(onPath('agent-bwrap') ?? need('bwrap')),
    });
    return SRT.wrapWithSandbox(inner, '/bin/bash');
}

/**
 * Mounts that keep a container from moving the git dir away, hooks and all, and
 * putting another in its place. Only a mount point can't be moved, and only in
 * a mount namespace that has it, so each directory from the writable one down to
 * the hooks must be one. All writable ones go first, parents before children:
 * one that came later would cover the read-only mounts below it.
 */
function pinGitDirs() {
    const writable = new Set();
    const readOnly = new Set();
    for (const dir of dirs) {
        const git = gitDirs(dir);
        if (!git) continue;
        // The .git file of a linked worktree, or the git dir itself.
        for (const path of [git.linked && join(git.top, '.git'), git.common].filter(Boolean)) {
            const roots = dirs.filter((d) => under(path, [d]));
            if (!roots.length) continue;
            const root = roots.reduce((x, y) => (x.length < y.length ? x : y));
            const isFile = path !== git.common;
            readOnly.add(isFile ? path : join(path, 'hooks'));
            for (let p = isFile ? dirname(path) : path; p !== root && under(p, [root]); p = dirname(p)) writable.add(p);
        }
    }
    const inOrder = [...writable].sort((x, y) => x.length - y.length);
    return [...inOrder.flatMap((p) => ['--bind', p, p]), ...[...readOnly].flatMap((p) => ['--ro-bind', p, p])].map(quote).join(' ');
}

/** Replace what must be in the command exactly once, so that another SRT can't pass unnoticed. */
function swap(text, from, to) {
    if (text.split(from).length !== 2) fail(`Sandbox Runtime's command no longer has one "${from}":\n${text}`);
    return text.replace(from, () => to);
}

/** `systemd-run`, if there is a user's systemd, to keep the daemon out of the cgroup of whatever starts it. */
function ownScope() {
    const session = { ...env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` };
    const scope = ['--user', '--scope', '--quiet', '--collect'];
    const works = spawnSync('systemd-run', [...scope, 'true'], { env: session, stdio: 'ignore' }).status === 0;
    return works ? { argv: [need('systemd-run'), ...scope], env: session } : { argv: [], env };
}

async function up() {
    if (running()) fail(`${name} is already running`);
    for (const tool of ['newuidmap', 'rootlesskit', 'dockerd-rootless.sh']) need(tool);
    rmSync(at.outer, { recursive: true, force: true });
    for (const d of [at.data, at.run]) mkdirSync(d, { recursive: true, mode: 0o700 });
    // Emptied, not replaced: a running agent has this very directory mounted.
    for (const entry of readdirSync(at.run)) rmSync(join(at.run, entry), { recursive: true, force: true });
    // In namespace 1 the user is root, with these for the next namespace.
    writeFileSync(at.subid, 'root:1:65536\n');
    const inner = [
        `export HOME=${quote(base)} XDG_RUNTIME_DIR=${quote(at.run)}`,
        // What dockerd-rootless.sh runs itself, but it refuses to start as root,
        // which the user is by now. Without --detach-netns, which keeps dockerd
        // itself off the host's network, abstract sockets included.
        'export _DOCKERD_ROOTLESS_CHILD=1 DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false',
        `exec rootlesskit --state-dir=${quote(join(at.run, 'rootlesskit'))} --net=${NET} --mtu=${MTU} --disable-host-loopback --port-driver=builtin ` +
            `--copy-up=/etc --copy-up=/run dockerd-rootless.sh --data-root ${quote(at.data)} --exec-root ${quote(join(at.run, 'exec'))} ` +
            `--pidfile ${quote(join(at.run, 'dockerd.pid'))} -H ${quote(`unix://${at.sock}`)}`,
    ].join('; ');
    let cmd = await view([at.data, at.run], inner);
    cmd = swap(cmd, '--unshare-user --cap-drop ALL', '--cap-add ALL');
    // The kernel lets a container have a /sys only where one can be seen already.
    // The user owns some of what is in there, and container root is the user: it
    // could kill any program of theirs through its cgroup, or abort a FUSE mount.
    const readOnly = ['/sys/fs/cgroup', '/sys/fs/fuse/connections'].filter((p) => existsSync(p));
    cmd = swap(cmd, '--tmpfs /sys ', `--bind /sys /sys ${readOnly.map((p) => `--ro-bind ${p} ${p} `).join('')}`);
    cmd = swap(cmd, '--dev /dev ', `--dev /dev --dev-bind /dev/net/tun /dev/net/tun --ro-bind ${quote(at.subid)} /etc/subuid --ro-bind ${quote(at.subid)} /etc/subgid ${pinGitDirs()} `);
    const log = openSync(at.log, 'w');
    const scope = ownScope();
    if (!scope.argv.length) console.error("WARNING: there is no systemd of the user's, so the daemon shares the cgroup of what starts it");
    const [program, ...args] = [...scope.argv, need('rootlesskit'), '--net=host', `--state-dir=${at.outer}`, '/bin/bash', '-c', cmd];
    const child = spawn(program, args, { detached: true, cwd: '/', env: scope.env, stdio: ['ignore', log, log] });
    writeFileSync(at.pid, `${child.pid}`);
    let ended = false;
    child.on('exit', () => (ended = true));
    child.unref();
    const from = Date.now();
    while (!ended && Date.now() - from < START_MS) {
        if (existsSync(at.sock) && spawnSync('docker', ['-H', `unix://${at.sock}`, 'version'], { stdio: 'ignore' }).status === 0) {
            console.error(`up in ${Date.now() - from} ms`);
            console.log(at.sock);
            return;
        }
        await new Promise((r) => setTimeout(r, 100));
    }
    console.error(readFileSync(at.log, 'utf8').split('\n').slice(-25).join('\n'));
    down({ gently: false });
    fail(`${name} did not start; see ${at.log}`);
}

function running() {
    try {
        const pid = Number(readFileSync(at.pid, 'utf8'));
        // Not another process that has the pid now.
        return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(at.outer) && pid;
    } catch {
        return null;
    }
}

/** The daemon itself, as the host sees it. */
function dockerd() {
    for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
        try {
            const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
            if (argv[0].endsWith('dockerd') && argv.includes(at.data)) return Number(pid);
        } catch {
            // It ended.
        }
    }
    return null;
}

function down({ gently = true } = {}) {
    const pid = running();
    if (!pid) return;
    const wait = (seconds, busy) => {
        for (let i = 0; i < seconds * 10 && busy(); i++) spawnSync('sleep', ['0.1']);
    };
    // It stops its containers first, which gives a database time to finish.
    const daemon = gently && dockerd();
    if (daemon) {
        process.kill(daemon, 'SIGTERM');
        wait(20, running);
    }
    if (running()) process.kill(pid, 'SIGTERM');
    wait(5, running);
    // bwrap dies with its parent, and what is left with bwrap's pid namespace.
    if (running()) process.kill(pid, 'SIGKILL');
}

if (command === 'up') {
    await up();
    process.exit(0);
} else if (command === 'run') {
    const inner = `export DOCKER_HOST=${quote(`unix://${at.sock}`)} HOME=/tmp; cd ${quote(dirs[0])}; ${rest.slice(split + 1).map(quote).join(' ')}`;
    // Its view has the daemon's runtime directory: only the socket would do, but SRT binds no file that is replaced.
    const child = spawn('/bin/bash', ['-c', await view([at.run], inner)], { stdio: 'inherit', env });
    child.on('exit', (code) => process.exit(code ?? 1));
} else {
    down({ gently: command === 'down' });
    // Files of subordinate uids can only be deleted in a namespace that has them.
    if (command === 'clean') spawnSync('rootlesskit', ['rm', '-rf', base], { stdio: 'inherit' });
}
