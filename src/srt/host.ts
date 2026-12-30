// What of the host a sandbox gets besides its directories: the toolchain, and
// the opt-ins that hand over a credential or a socket. Each function adds to
// the policy; those the agent is told about return what to say.

import { spawnSync } from 'node:child_process';
import {
    accessSync,
    chmodSync,
    constants,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { gitGuards, holdsHome, isDir, isFile, isLink, makeGuarded } from '../paths.js';
import { workspaceKey } from './harness.js';
import type { Launch, Policy } from './policy.js';
import { messageOf } from '../json.js';

export function onPath(name: string, path = process.env.PATH ?? ''): string | null {
    for (const dir of path.split(delimiter).filter(Boolean)) {
        try {
            accessSync(join(dir, name), constants.X_OK);
            if (statSync(join(dir, name)).isFile()) return join(dir, name);
        } catch {
            // Not here.
        }
    }
    return null;
}

const isSocket = (p: string | undefined): p is string => Boolean(p) && (statSync(p!, { throwIfNoEntry: false })?.isSocket() ?? false);
const run = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}) =>
    spawnSync(cmd, args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], ...opts });
const runDir = () => `/run/user/${process.getuid!()}`;

/**
 * The launch's own temporary directory, on the host and at the same path in
 * the sandbox. One that can't hold programs would break compilers and test
 * runners, so try it out.
 */
export function makeTmp(harness: string, { env, cache, warn }: Pick<Launch, 'env' | 'cache' | 'warn'>): string {
    for (const parent of [env.TMPDIR || '/tmp', join(cache, 'tmp')]) {
        let dir;
        try {
            if (parent.startsWith(cache)) mkdirSync(parent, { recursive: true });
            dir = mkdtempSync(join(realpathSync(parent), `agent-sandbox-${harness}.`));
            const probe = join(dir, '.exec-probe');
            writeFileSync(probe, '#!/bin/sh\nexit 0\n');
            chmodSync(probe, 0o700);
            const works = spawnSync(probe).status === 0;
            rmSync(probe);
            if (works) return dir;
            rmSync(dir, { recursive: true });
            warn(`WARNING: ${parent} does not allow execution, so it can't hold the sandbox's temporary directory`);
        } catch (e) {
            warn(`WARNING: no temporary directory for the sandbox in ${parent} (${messageOf(e)})`);
        }
    }
    throw new Error("there is nowhere to put the sandbox's temporary directory; set TMPDIR");
}

/**
 * Git hooks, which the host would run, and a worktree's .git file, which says
 * where its repo is, are read-only in the checkout each of `dirs` is in. Those
 * of repos further down, submodules included, are not.
 */
export function protectGit(policy: Policy, dirs: readonly string[]): void {
    // Swapped for a link since it was looked at, it would have what that leads to mounted.
    const protect = (p: string) => {
        const path = policy.readOnly(p);
        if (path !== p) throw new Error(`${p} has become a link to ${path}, which can't be protected`);
    };
    for (const { path, dir } of gitGuards(dirs)) {
        if (policy.modeOf(dir ?? path) !== 'rw') continue;
        // An agent could have made it, to have what it leads to mounted, or
        // could put hooks of its own in its place.
        if (dir && isLink(path))
            throw new Error(`${path} is a symlink, which can't be protected. Put the hooks themselves there, or name their directory in git's core.hooksPath`);
        makeGuarded({ path, dir });
        protect(path);
    }
}

// --- toolchain ---------------------------------------------------------------

/** The bin dir of the Node the sandbox should have, or null for the system's. */
function nodeDir({ env, home, workspace, warn }: Launch): string | null {
    // Node itself says where it is, as the command may be a version manager's
    // shim. Asked in $HOME: in the workspace a shim would act on files an
    // agent can write.
    const dirOf = (command: string) => {
        const { status, stdout } = run(command, ['-p', 'process.execPath'], { cwd: home });
        if (status === 0 && stdout.startsWith('/')) return dirname(realpathSync(stdout.trim()));
        warn(`note: ${command} doesn't run in your home directory, so the sandbox uses the system's node; set NODE_BIN to the one you want.`);
        return null;
    };
    if (env.NODE_BIN) return dirOf(resolve(env.NODE_BIN));
    const versions = join(home, '.nvm/versions/node');
    const rc = join(workspace, '.nvmrc');
    if (existsSync(rc) && isDir(versions)) {
        const want = readFileSync(rc, 'utf8').trim().replace(/^v?/, 'v');
        // Anything but a version (lts/*, or a path) is left to the fallback.
        if (/^v\d+(\.\d+)*$/.test(want)) {
            const major = `${want.split('.')[0]}.`;
            const newest = readdirSync(versions)
                .filter((v) => v.startsWith(major))
                .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
                .at(-1);
            for (const version of [want, newest]) if (version && existsSync(join(versions, version, 'bin/node'))) return join(versions, version, 'bin');
        }
    }
    const shells = onPath('node', env.PATH);
    return shells && dirOf(shells);
}

function grantNode(ctx: Launch): void {
    const { policy, env, home, warn } = ctx;
    if (env.NO_NODE === '1') return;
    const dir = nodeDir(ctx);
    if (!dir || dir === '/usr/bin') return;
    if (holdsHome(dir)) return warn(`note: node is in ${dir}, which is too broad to mount; the sandbox uses the system one.`);
    const root = dirname(dir);
    // The whole install only when that holds nothing else: not for a node in
    // ~/bin or ~/.local/bin.
    if (isDir(join(root, 'include/node')) && root !== join(realpathSync(home), '.local')) policy.readable(root);
    else for (const p of [dir, join(root, 'lib/node_modules')]) policy.readable(p);
    policy.path.push(dir);
}

/**
 * ~/.local/bin is on the sandbox PATH, but a tool in a virtualenv (uv tool
 * install, pipx) has only a link there, so bring the venv and the Python its
 * pyvenv.cfg names. An agent may have written that file, so what it names
 * counts only if it holds a Python.
 */
function grantVenvTools(policy: Policy, bin: string): void {
    const isPython = (root: string) =>
        ['lib'].some(
            (lib) => isDir(join(root, lib)) && readdirSync(join(root, lib)).some((d) => /^(python|pypy)/.test(d) && existsSync(join(root, lib, d, 'os.py'))),
        );
    for (const entry of readdirSync(bin, { withFileTypes: true })) {
        if (!entry.isSymbolicLink()) continue;
        const target = isFile(join(bin, entry.name)) && realpathSync(join(bin, entry.name));
        const venv = target && dirname(dirname(target));
        if (!venv || !existsSync(join(venv, 'pyvenv.cfg'))) continue;
        policy.readable(venv);
        const home = /^\s*home\s*=\s*(\/.*?)\s*$/m.exec(readFileSync(join(venv, 'pyvenv.cfg'), 'utf8'))?.[1];
        if (!home || !isDir(home)) continue;
        // uv names it through a link, which the venv's own python goes through.
        const named = dirname(resolve(home));
        const root = realpathSync(named);
        if (!isPython(root) || holdsHome(root)) continue;
        policy.readable(root);
        if (root !== named) policy.links.set(named, root);
    }
}

export function grantToolchain(ctx: Launch): void {
    const { policy, env, home, cache, workspace } = ctx;
    const there = (p: string) => policy.readable(join(home, p));
    policy.path.push(...(env.EXTRA_PATH ?? '').split(':').filter(Boolean));
    if (env.NO_NPM_GLOBAL !== '1') {
        // npm's own global dir is read-only in there. This one is the
        // workspace's, since what is in its bin dir runs in every sandbox that
        // has it.
        const prefix = env.NPM_GLOBAL_DIR || join(cache, 'npm', workspaceKey(workspace));
        for (const d of ['lib/node_modules', 'bin']) mkdirSync(join(prefix, d), { recursive: true });
        policy.env.NPM_CONFIG_PREFIX = policy.writable(prefix, 'NPM_GLOBAL_DIR');
        policy.path.push(join(policy.env.NPM_CONFIG_PREFIX, 'bin'));
    }
    grantNode(ctx);
    for (const p of ['.nvm', '.config/git', '.gitconfig']) {
        const real = there(p);
        if (real && real !== join(home, p)) policy.links.set(join(home, p), real);
    }
    const bin = join(home, '.local/bin');
    if (isDir(bin)) {
        const real = there('.local/bin');
        if (real && real !== bin) policy.links.set(bin, real);
        if (env.NO_VENV_TOOLS !== '1') grantVenvTools(policy, bin);
    }
    // Only run from there, never written.
    if (env.NO_PLAYWRIGHT !== '1') there('.cache/ms-playwright');
    policy.path.push(bin, '/usr/local/bin', '/usr/bin', '/bin');
}

// --- opt-ins -----------------------------------------------------------------

/** The daemon's own socket, when run without `kronik sandbox`, which gives agents one that checks what they ask (see ../docker). */
export function grantDocker({ policy, env, warn }: Launch): void {
    if (env.ALLOW_DOCKER !== '1') return;
    const socket = env.DOCKER_SOCK || ['/var/run/docker.sock', '/run/docker.sock'].find(isSocket);
    if (!isSocket(socket)) throw new Error('ALLOW_DOCKER=1 but no docker socket found (set DOCKER_SOCK=/path)');
    policy.env.DOCKER_HOST = `unix://${policy.readable(socket)}`;
    warn(`WARNING: ALLOW_DOCKER=1 mounts the host docker socket (${socket}); the sandbox no longer protects the host from this agent.`);
}

/** The display. Returns whether there is one. Wayland only: its clients can't read each other's windows. */
export function grantGui({ policy, env, warn }: Launch): boolean {
    if (env.NESTED_USERNS === '1') policy.nestedNamespaces = true;
    if (env.ALLOW_GUI !== '1') return false;
    const name = env.WAYLAND_DISPLAY;
    const socket = name ? resolve(env.XDG_RUNTIME_DIR || runDir(), name) : undefined;
    if (!isSocket(socket)) {
        warn(
            "note: ALLOW_GUI=1 but there is no Wayland display, the only kind the srt backend gives a sandbox, so GUI apps in it can't open a window. The bwrap backend also does X11.",
        );
        return false;
    }
    const inside = join(runDir(), basename(socket));
    const real = policy.readable(socket) ?? socket;
    if (real !== inside) policy.links.set(inside, real);
    Object.assign(policy.env, {
        XDG_RUNTIME_DIR: runDir(),
        WAYLAND_DISPLAY: basename(socket),
        XDG_SESSION_TYPE: 'wayland',
        ELECTRON_OZONE_PLATFORM_HINT: 'auto',
    });
    // Chromium builds its own sandbox out of user namespaces.
    policy.nestedNamespaces = true;
    for (const browser of [
        'brave-browser',
        'google-chrome',
        'google-chrome-stable',
        'chromium',
        'chromium-browser',
        'microsoft-edge',
        'microsoft-edge-stable',
    ]) {
        const file = onPath(browser, env.PATH);
        if (file) policy.readable(dirname(realpathSync(file)));
    }
    warn(
        'note: ALLOW_GUI=1 (wayland): browsers started inside the sandbox open real windows on your display, and their profiles live in the throwaway home, so they vanish on exit.',
    );
    return true;
}

/** The X server's abstract socket is in reach, as the network is shared. */
export function warnOfOpenX({ env, warn }: Launch): void {
    if (!env.DISPLAY) return;
    const { stdout } = run('xhost', [], { timeout: 5000 });
    const lines = (stdout ?? '').toLowerCase().split('\n');
    if (lines.some((l) => l === `si:localuser:${(env.USER ?? '').toLowerCase()}` || l === 'local:' || l.startsWith('access control disabled'))) {
        warn(
            'WARNING: your X server lets in every program of yours, the sandboxed agent too: it can read your keystrokes and type into your X11 windows. sandbox/README.md says how to close that.',
        );
    }
}

/**
 * A git setting: the user's value of it, and the one in force in the workspace.
 * Split at NULs, as a value in the repo's config may hold a line break and
 * what looks like a line of the user's after it.
 */
function gitSetting(workspace: string, name: string, ...opts: string[]): { user: string; all: string } {
    const out = { user: '', all: '' };
    const fields = (run('git', ['-C', workspace, 'config', '-z', '--show-scope', ...opts, '--get-all', name]).stdout ?? '').split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) {
        const [scope, value] = fields.slice(i, i + 2);
        out.all = value;
        if (scope !== 'local' && scope !== 'worktree') out.user = value;
    }
    return out;
}

/**
 * Signed commits: the public keyring, and the gpg-agent's restricted socket,
 * which signs but exports no key. On when the user's own git config signs. The
 * repo's alone can't turn it on, since an agent can write that.
 */
export function grantGpg({ policy, env, home, workspace, warn }: Launch): void {
    const forced = env.GPG_FORWARD === '1';
    if (env.NO_GPG_FORWARD === '1') return;
    if (!forced) {
        const signs = ['commit.gpgsign', 'tag.gpgsign'].map((s) => gitSetting(workspace, s, '--type=bool')).filter((s) => s.all === 'true');
        if (!signs.length) return;
        if (!signs.some((s) => s.user === 'true')) {
            return warn(
                "note: only this repo's git config asks for signed commits, and an agent can write that, so the gpg-agent isn't forwarded. GPG_FORWARD=1 forwards it.",
            );
        }
    }
    const { user, all } = gitSetting(workspace, 'gpg.format');
    // Nor may the repo turn the user's ssh signing into gpg.
    const format = !forced && user && user !== 'openpgp' ? user : all;
    if (format && format !== 'openpgp') {
        return warn(
            `note: commit signing uses gpg.format=${format}; the sandbox only forwards OpenPGP (gpg) signing, so signing may fail inside it (NO_GPG_FORWARD=1 to silence).`,
        );
    }
    const keyring = env.GNUPGHOME || join(home, '.gnupg');
    const socket = run('gpgconf', ['--list-dirs', 'agent-extra-socket']).stdout?.trim();
    if (!isDir(keyring) || !isSocket(socket)) {
        return warn(
            `note: commit signing is configured but the keyring or the gpg-agent's restricted socket (${socket || 'agent-extra-socket'}) wasn't found; skipping forwarding (commits may fail to sign).`,
        );
    }
    for (const name of ['pubring.kbx', 'pubring.gpg', 'pubring.db', 'trustdb.gpg', 'gpg.conf', 'common.conf']) {
        if (existsSync(join(keyring, name))) policy.copies.set(join(home, '.gnupg', name), readFileSync(join(keyring, name)));
    }
    // Where gpg looks for the agent of the default homedir.
    policy.links.set(join(runDir(), 'gnupg/S.gpg-agent'), policy.readable(socket) ?? socket);
    const keyboxd = join(dirname(socket), 'S.keyboxd');
    if (isSocket(keyboxd)) {
        const real = policy.readable(keyboxd) ?? keyboxd;
        if (real !== join(runDir(), 'gnupg/S.keyboxd')) policy.links.set(join(runDir(), 'gnupg/S.keyboxd'), real);
    }
    warn(
        "note: forwarding the host gpg-agent so the sandbox can sign commits; the secret key stays on the host and can't be exported (NO_GPG_FORWARD=1 disables this).",
    );
}

/** The hosts of the workspace's ssh remotes, as known_hosts spells them. */
function sshHosts(workspace: string): Set<string> {
    const hosts = new Set<string>();
    for (const line of (run('git', ['-C', workspace, 'remote', '-v']).stdout ?? '').split('\n')) {
        const url = line.split(/\s+/)[1] ?? '';
        const full = /^ssh:\/\/(?:[^@/]*@)?([^:/]+)(?::(\d+))?/.exec(url);
        if (full) hosts.add(full[2] && full[2] !== '22' ? `[${full[1]}]:${full[2]}` : full[1]);
        else if (!/^[./]|:\/\//.test(url) && url.includes(':')) hosts.add(url.split(':')[0].replace(/^.*@/, ''));
    }
    return hosts;
}

/**
 * What it takes to push and open a PR: the ssh-agent, which signs without
 * giving up the key, and gh's token, which does enter the sandbox. Returns
 * whether each works.
 */
export function grantSsh({ policy, env, home, workspace, warn }: Launch): { ssh: boolean; gh: boolean } {
    const realDir = env.ALLOW_SSH_DIR === '1';
    if (env.ALLOW_SSH === '0' || (env.ALLOW_SSH !== '1' && !realDir)) return { ssh: false, gh: false };
    const dir = join(home, '.ssh');
    const hosts = sshHosts(workspace);
    if (realDir && isDir(dir)) {
        const real = policy.readable(dir);
        if (real && real !== dir) policy.links.set(dir, real);
        warn('WARNING: ALLOW_SSH_DIR=1 mounts your real ~/.ssh; the agent can read your PRIVATE keys and the network is open, so they can leave the machine.');
    } else if (!realDir) {
        for (const name of isDir(dir) ? readdirSync(dir) : []) {
            if (name.endsWith('.pub') && isFile(join(dir, name))) policy.copies.set(join(dir, name), readFileSync(join(dir, name)));
        }
        const file = join(dir, 'known_hosts');
        // -F also finds hashed entries.
        const entries = (host: string) => (run('ssh-keygen', ['-F', host, '-f', file]).stdout ?? '').split('\n').filter((l) => l && !l.startsWith('#'));
        const known = !existsSync(file)
            ? []
            : env.SSH_KNOWN_HOSTS === 'all'
              ? [readFileSync(file, 'utf8')]
              : [...new Set(['github.com', ...hosts])].flatMap(entries);
        if (known.length) policy.copies.set(file, `${known.join('\n')}\n`);
        const unknown = env.SSH_KNOWN_HOSTS === 'all' ? [] : [...hosts].filter((h) => !existsSync(file) || !entries(h).length);
        if (unknown.length)
            warn(
                `note: no known_hosts entry for this repo's ssh remote (${unknown.join(' ')}), so ssh inside the sandbox will refuse to connect. Connect once from the host first (or SSH_KNOWN_HOSTS=all).`,
            );
    }
    const socket = env.SSH_AUTH_SOCK;
    const ssh = isSocket(socket);
    if (ssh) {
        policy.env.SSH_AUTH_SOCK = policy.readable(socket) ?? socket;
        if (run('ssh-add', ['-l'], { env: { ...process.env, SSH_AUTH_SOCK: socket } }).status === 1)
            warn('note: forwarding the host ssh-agent, but it holds no keys. Run `ssh-add` on the host, or pushes over ssh will fail.');
    } else if (hosts.size && !realDir) {
        warn(
            "note: this repo has an ssh remote but no host ssh-agent is running ($SSH_AUTH_SOCK unset), so the sandbox can't push. Start one and `ssh-add` your key on the host.",
        );
    }
    return { ssh: ssh || realDir, gh: grantGh({ policy, env, home, warn }) };
}

function grantGh({ policy, env, home, warn }: Omit<Launch, 'cache' | 'workspace'>): boolean {
    if (env.NO_GH_AUTH === '1') return false;
    policy.env.GH_NO_UPDATE_NOTIFIER = '1';
    const token = env.GH_TOKEN || env.GITHUB_TOKEN;
    if (token) {
        policy.env.GH_TOKEN = token;
        return true;
    }
    const dir = join(home, '.config/gh');
    if (isDir(dir)) {
        const real = policy.readable(dir);
        if (real && real !== dir) policy.links.set(dir, real);
        if (existsSync(join(dir, 'hosts.yml')) && readFileSync(join(dir, 'hosts.yml'), 'utf8').includes('oauth_token:')) return true;
    }
    if (onPath('gh', env.PATH))
        warn(
            "note: gh has no token in its config (it may be in your keyring, which the sandbox can't reach), so the agent can't open PRs. Set GH_TOKEN, to a fine-grained token if you can.",
        );
    return false;
}
