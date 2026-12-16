// `kronik sandbox <harness> [-- args]`: start an agent in this tab inside the
// bundled agent-sandbox.sh, a generic bwrap sandbox, with what coordination
// needs added through its general settings (RO_BINDS, REF_DIRS, RW_DIRS,
// EXTRA_PATH, PASS_ENV, SANDBOX_NOTE_EXTRA): the restricted socket of its
// converse daemon, the `kronik` command, Kronik's config, the relay's socket
// for its account and the workspace's shared handoff dir. Never Herdr's
// control socket: the agent reaches Herdr through the relay. Everything
// else, directories and opt-ins such as SSH, is the user's, set in the
// environment by a launcher script.
//
// The workspace's `sandbox` block in Kronik's config adds the user's part:
// opt-ins, directories and other settings, with a project root and, in a
// linked worktree, the repo's git dir inferred where the block doesn't say.
// What the caller's environment sets wins over the block.
//
// It runs on the host, before the sandbox exists, so it works out the tab's
// account and workspace from Herdr, whether a handoff or the user started it.

import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { agentForTab } from './agents.js';
import { shq } from './handoff.js';
import { loadConfig, workspaceConfig, sandboxSettings, notSetUp, configDir, stateDir, socketPath, SANDBOX_ALLOW } from './config.js';
import { tabNumber, accountFor } from './naming.js';

const SCRIPT = fileURLToPath(new URL('../sandbox/agent-sandbox.sh', import.meta.url));
const PACKAGE = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
// What agent-sandbox.sh always puts on the sandbox PATH.
const SANDBOX_PATH = () => [join(homedir(), '.local/bin'), '/usr/local/bin', '/usr/bin', '/bin'];

function onPath(name, path = '') {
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

/** The agent for this tab, from Herdr and Kronik's config. Throws why there is none. */
function tabAgent(env) {
    if (env.HERDR_ENV !== '1' || !env.HERDR_TAB_ID) throw new Error('not in a Herdr tab, so there is no account to sandbox an agent with');
    const config = loadConfig();
    const agent = agentForTab(env.HERDR_TAB_ID, { config });
    if (agent) return agent;
    // Why not.
    const tab = herdr.getTab(env.HERDR_TAB_ID);
    const workspace = herdr.getWorkspace(tab.workspace_id);
    const ws = workspaceConfig(config, workspace);
    if (!ws) throw new Error(notSetUp(config, workspace));
    const n = tabNumber(tab.label);
    if (n === null || n > config.max_tabs) {
        throw new Error(`tab "${tab.label}" has no number up to ${config.max_tabs}, so it has no XMPP account`);
    }
    throw new Error(`there is no converse account ${accountFor(ws.account_prefix, n)} for tab "${tab.label}"`);
}

/**
 * The nearest directory at or above `from` for which `holds` is true,
 * stopping below the home directory so that is never mounted whole.
 */
function codeDir(from, holds) {
    const home = realpathSync(homedir());
    for (let dir = from; dir !== '/' && dir !== home; dir = dirname(dir)) {
        if (holds(dir)) return dir;
    }
    return null;
}

/** What Kronik adds to the sandbox, gathered as agent-sandbox.sh's settings take it. */
class Grants {
    ro = [];
    ref = [];
    rw = [];
    path = [];
    env = {};
    notes = [];
    warnings = [];

    // The script splits RO_BINDS and EXTRA_PATH at ":".
    #plain(p) {
        if (/[\n:]/.test(p)) {
            this.warnings.push(`${p} has a line break or ":" in it, so it isn't mounted`);
            return false;
        }
        return true;
    }
    readOnly(p) {
        if (!this.#plain(p)) return false;
        if (!this.ro.includes(p)) this.ro.push(p);
        return true;
    }
    // A command's dir, mounted and on PATH, unless the sandbox has it already.
    command(file) {
        const dir = dirname(file);
        if (SANDBOX_PATH().includes(dir) || !this.#plain(dir)) return;
        this.readOnly(dir);
        if (!this.path.includes(dir)) this.path.push(dir);
    }
    /**
     * A command, on PATH under `name`. One that runs on Node gets a wrapper,
     * in this account's own dir, that starts it with the Node running Kronik:
     * the sandbox's own is the workspace's choice (.nvmrc) and may be too old.
     * The dir it's installed in would bring its Node, ahead of that choice.
     */
    nodeCommand(name, file, account) {
        const script = realpathSync(file);
        if (!/^#!.*\bnode\b/.test(readFileSync(script, 'utf8').split('\n', 1)[0])) return this.command(file);
        const dir = join(stateDir(), 'bin', account);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        // Renamed into place: a running agent of this account may be using it.
        const tmp = join(dir, `.${name}.${process.pid}`);
        writeFileSync(tmp, `#!/bin/sh\nexec ${shq(process.execPath)} ${shq(script)} "$@"\n`);
        chmodSync(tmp, 0o755);
        renameSync(tmp, join(dir, name));
        this.command(join(dir, name));
        if (!process.execPath.startsWith('/usr/')) this.readOnly(process.execPath);
    }
}


async function grantConverse(g, agent) {
    const { account, room, owner, ws, restrictedDir } = agent;
    const cli = onPath(converse.converseBin(), process.env.PATH) ?? converse.converseBin();
    let endpoint;
    try {
        endpoint = await converse.restrictedEndpoint(account, cli);
    } catch (e) {
        g.warnings.push(`no restricted Converse connection for ${account} (${e.message.split('\n')[0]}), so the agent gets no XMPP`);
        return;
    }
    const { socket, local } = endpoint;
    // Mount Converse's own dedicated directory so a local restart works.
    // A custom or forwarded endpoint can share its directory with other files
    // and sockets, so grant only the endpoint there.
    if (!g.readOnly(local && !restrictedDir ? dirname(socket) : socket)) return;
    Object.assign(g.env, { CONVERSE_SOCKET: socket, CONVERSE_ACCOUNT: account });
    if (room) g.env.CONVERSE_ROOM = room;
    if (owner) g.env.CONVERSE_OWNER = owner;

    // The CLI's code: the nearest dir above it holding @converse/daemon.
    try {
        const code = codeDir(dirname(realpathSync(cli)), (d) => existsSync(join(d, 'node_modules/@converse/daemon')));
        if (code) g.readOnly(code);
        else g.warnings.push(`no dir holding node_modules/@converse/daemon was found above ${cli}, so converse's code isn't mounted`);
        g.nodeCommand('converse', cli, account);
    } catch {
        g.warnings.push(`${cli} wasn't found, so converse's code isn't mounted`);
    }

    // The daemon logs of the workspace's accounts, read-only, so the agent can
    // see why a send or join failed, its own or a teammate's. Only the logs:
    // the rest of each account's state stays out.
    const accounts = join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'converse/accounts');
    const mine = new RegExp(`^${ws.account_prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-tab-\\d+$`);
    let names = [];
    try {
        names = readdirSync(accounts);
    } catch {
        // No logs yet.
    }
    for (const name of names) {
        const log = join(accounts, name, 'daemon.log');
        if (!mine.test(name) || !existsSync(log) || !lstatSync(log).isFile()) continue;
        g.readOnly(log);
        if (name === account) g.env.CONVERSE_LOG = log;
    }
}

function grantKronik(g, agent) {
    g.readOnly(PACKAGE);
    const cli = onPath('kronik', process.env.PATH);
    if (cli) {
        // The one on PATH may be another checkout than the one running.
        const code = codeDir(dirname(realpathSync(cli)), (d) => existsSync(join(d, 'package.json')));
        if (code) g.readOnly(code);
        g.nodeCommand('kronik', cli, agent.account);
    } else g.warnings.push("kronik isn't on PATH, so the agent gets no kronik command");
    // Its config and workspace pins, read-only. The rest of its state stays
    // out: for that the agent asks the relay.
    const config = configDir();
    const state = stateDir();
    Object.assign(g.env, { KRONIK_CONFIG_DIR: config, KRONIK_STATE_DIR: state });
    if (existsSync(config)) g.readOnly(config);
    if (existsSync(join(state, 'workspaces'))) g.readOnly(join(state, 'workspaces'));
    // The relay's socket: its dir, so a restarted relay's new one is reachable.
    // The relay may not have made it yet, so make it here, private.
    const socket = socketPath(agent.account);
    mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
    g.readOnly(dirname(socket));
    g.env.KRONIK_SOCKET = socket;
}

// Every agent of a workspace sees one dir to hand files to the others,
// read-only, with only its own part (tab-N) writable on top. It sits at its
// host path inside the sandbox too, so a posted path opens as it is.
function grantShared(g, agent) {
    const group = join(stateDir(), 'shared', agent.ws.account_prefix);
    const own = join(group, `tab-${agent.n}`);
    mkdirSync(own, { recursive: true, mode: 0o700 });
    g.ref.push(group);
    g.rw.push(own);
    Object.assign(g.env, { SANDBOX_SHARED: group, SANDBOX_SHARED_OWN: own });
    g.notes.push(
        `To hand files (specs, diffs, logs, notes) to the other agents you coordinate with, write them under ${own} ($SANDBOX_SHARED_OWN) and post the full path; that dir is yours alone. The others' files are under ${group} ($SANDBOX_SHARED), one subdir each, and are READ-ONLY to you. Files there outlive this session but are not project history: anything durable belongs in the repo or the issue tracker.`,
    );
}

const join2 = (sep, ...parts) => parts.filter(Boolean).join(sep);
// REF_DIRS and RW_DIRS are split at spaces, or at line breaks if they have
// any, which is how a dir with a space in its name gets through.
const splitDirs = (list = '') => list.split(list.includes('\n') ? '\n' : /\s+/).filter(Boolean);
const joinDirs = (dirs) => (dirs.some((d) => /\s/.test(d)) ? dirs.map((d) => `${d}\n`).join('') : dirs.join(' '));
const isDir = (p) => {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
};

/** The dir agent-sandbox.sh will take as the workspace, by the same rule. */
function workspaceDir(args, cwd) {
    const a = args[1];
    if (a && !a.startsWith('-') && (a.includes('/') || a === '.' || a === '..' || isDir(resolve(cwd, a)))) return resolve(cwd, a);
    return cwd;
}

/**
 * The git dirs of the checkout `dir` is in, read from the files rather than
 * by running git, which a checkout an agent can write could turn into code
 * run on the host: { top, common, linked }, or null outside a repo. `top` is
 * the top of the checkout.
 *
 * A linked worktree's `.git` file is the agent's to write, so where it
 * points is trusted only when that is a repo whose own record of the worktree
 * (`<common>/worktrees/<name>/gitdir`), outside the worktree, points back at
 * it. Any other `.git` file, a submodule's included, gives nothing. Nor does a
 * `.git` that is a symlink, which an agent could aim at any directory.
 */
export function gitDirs(dir) {
    for (let d = dir; ; d = dirname(d)) {
        const dot = join(d, '.git');
        let st = null;
        try {
            st = lstatSync(dot);
        } catch {
            // Not here.
        }
        if (st?.isDirectory()) return { top: d, common: dot, linked: false };
        if (st) return st.isFile() ? linkedGitDirs(dot) : null;
        if (d === '/') return null;
    }
}

function linkedGitDirs(dot) {
    try {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, 'utf8'));
        if (!m) return null;
        const gitdir = realpathSync(resolve(dirname(dot), m[1]));
        const common = realpathSync(resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim()));
        const back = realpathSync(resolve(gitdir, readFileSync(join(gitdir, 'gitdir'), 'utf8').trim()));
        if (dirname(gitdir) !== join(common, 'worktrees') || back !== realpathSync(dot)) return null;
        // A worktree in <repo>/.claude/worktrees/<name> has that shape itself,
        // so an agent could pass it off as its own record.
        const top = realpathSync(dirname(dot));
        if (under(gitdir, [top]) || !isGitDir(common)) return null;
        return { top, common, linked: true };
    } catch {
        return null;
    }
}

/** Whether git would take `dir` for a repo's git dir. */
const isGitDir = (dir) => existsSync(join(dir, 'HEAD')) && isDir(join(dir, 'objects')) && isDir(join(dir, 'refs'));

/** Whether mounting `p` would take in the whole home directory, or all of /. */
function tooBroad(p) {
    const home = realpathSync(homedir());
    let real;
    try {
        real = realpathSync(p);
    } catch {
        return false; // agent-sandbox.sh says it isn't there.
    }
    return real === '/' || home === real || home.startsWith(`${real}/`);
}

/**
 * A repo's parent as the project root, read-only, when that looks like a
 * directory of projects: inside $HOME with no dotdir on the way. A repo in
 * ~/.config or /tmp would bring in everything beside it.
 */
function inferredRoot(common) {
    if (!common.endsWith('/.git')) return null;
    const root = realpathSync(dirname(dirname(common)));
    const rel = relative(realpathSync(homedir()), root);
    return rel && !rel.split('/').some((part) => part.startsWith('.')) ? root : null;
}

/** `p` with its links resolved, or as it is if it isn't there. */
const real = (p) => {
    try {
        return realpathSync(p);
    } catch {
        return p;
    }
};

const under = (p, dirs) => dirs.some((d) => p === d || p.startsWith(`${d}/`));

/**
 * The workspace's sandbox block as agent-sandbox.sh's settings, with what it
 * leaves out inferred from the checkout: the project root is the parent of
 * the repo's main checkout (see inferredRoot), and a git dir outside the
 * workspace, where its commits go, is writable: a linked worktree's, or that
 * of the checkout the workspace is a subdirectory of. The rest of that checkout
 * is read-only: without it, git would take every file there for deleted.
 */
function settingsFrom(sb, env, dir) {
    if (!sb) return { set: {}, ref: [], rw: [], ro: [] };
    const set = {};
    for (const a of sb.allow) set[SANDBOX_ALLOW[a]] = '1';
    if (sb.skill_dirs.length) set.SKILL_DIRS = sb.skill_dirs.join(':');
    Object.assign(set, sb.env);
    dir = real(dir);
    const git = gitDirs(dir);
    const root = sb.project_root ?? (git && inferredRoot(git.common));
    if (root) set.PROJECT_ROOT = root;
    const rw = [...sb.rw_dirs];
    // Named even when a writable dir holds it, since a read-only grant
    // inside that dir (Kronik's own code) may hold it too.
    // Not a repo that is $HOME itself, which every directory in it is in.
    const ofHome = git && basename(git.common) === '.git' && realpathSync(dirname(git.common)) === realpathSync(homedir());
    const ro = [];
    if (git && !ofHome && !tooBroad(git.common) && !under(git.common, [dir])) {
        rw.push(git.common);
        // Not where the user has it writable already.
        const writable = [...sb.rw_dirs, ...splitDirs(env.RW_DIRS ?? sb.env.RW_DIRS)].map(real);
        if (git.top !== dir && !tooBroad(git.top) && !under(git.top, writable)) ro.push(git.top);
    }
    // The caller's own settings win.
    for (const k of Object.keys(set)) if (env[k] !== undefined) delete set[k];
    return { set, ref: sb.ref_dirs, rw, ro };
}

/**
 * What `kronik sandbox` execs: { file, argv, env, warnings }. `args` are
 * passed to agent-sandbox.sh as they are (`claude -- --resume`), and `env`
 * is the caller's, with Kronik's grants added to the settings it already has.
 */
export async function sandboxCommand(args, env = process.env) {
    const file = env.KRONIK_SANDBOX_SCRIPT || SCRIPT;
    const agent = tabAgent(env);
    // First, so a mistake in the config shows before the daemon's start.
    const mine = settingsFrom(sandboxSettings(loadConfig(), agent.ws.label), env, workspaceDir(args, process.cwd()));
    const g = new Grants();
    for (const dir of mine.ro) g.readOnly(dir);
    await grantConverse(g, agent);
    grantKronik(g, agent);
    grantShared(g, agent);

    const out = { ...env, ...mine.set };
    // Never left over from the caller's shell: each comes from this tab's
    // account, or isn't set. And no way to Herdr, which the relay makes unneeded.
    for (const name of ['CONVERSE_SOCKET', 'CONVERSE_ACCOUNT', 'CONVERSE_ROOM', 'CONVERSE_OWNER', 'CONVERSE_LOG', 'SANDBOX_SHARED', 'SANDBOX_SHARED_OWN', 'ALLOW_HERDR']) {
        delete out[name];
    }
    Object.assign(out, g.env);
    // What agents install with npm -g, one dir per Kronik workspace: that is
    // what opt-ins are set for, and an agent could leave a command there for
    // another with more of them. Not in npm-global, which all once shared.
    out.NPM_GLOBAL_DIR ||= join(out.SANDBOX_CACHE_HOME || join(homedir(), '.cache/agent-sandbox'), 'npm', agent.ws.account_prefix);
    // Each list takes the caller's value, else the block's env's, then Kronik's.
    out.RO_BINDS = join2(':', out.RO_BINDS, ...g.ro);
    out.REF_DIRS = joinDirs([...mine.ref, ...splitDirs(out.REF_DIRS), ...g.ref]);
    out.RW_DIRS = joinDirs([...mine.rw, ...splitDirs(out.RW_DIRS), ...g.rw]);
    out.EXTRA_PATH = join2(':', out.EXTRA_PATH, ...g.path);
    out.PASS_ENV = join2(' ', out.PASS_ENV, ...Object.keys(g.env));
    out.SANDBOX_NOTE_EXTRA = join2(' ', out.SANDBOX_NOTE_EXTRA, ...g.notes);
    for (const name of ['RO_BINDS', 'REF_DIRS', 'RW_DIRS', 'EXTRA_PATH', 'PASS_ENV', 'SANDBOX_NOTE_EXTRA']) {
        if (!out[name]) delete out[name];
    }
    return { file, argv: [file, ...args], env: out, warnings: g.warnings };
}
