// `kronik sandbox <harness> [-- args]`: start an agent in this pane inside a
// generic sandbox, srt/launch.js or the bundled agent-sandbox.sh (see
// BACKENDS), with what coordination needs added through its general settings (RO_BINDS, REF_DIRS, RW_DIRS,
// EXTRA_PATH, PASS_ENV, SANDBOX_NOTE_EXTRA): the restricted socket of its
// converse daemon, the `kronik` command, Kronik's config, the relay's socket
// for its account and the workspace's shared handoff dir. Never Herdr's
// control socket: the agent reaches Herdr through the relay. Nor Docker's: where
// docker is allowed, the agent gets a socket that checks what it asks. Everything
// else, directories and opt-ins such as SSH, is the user's, set in the
// environment by a launcher script.
//
// The workspace's `sandbox` block in Kronik's config adds the user's part:
// opt-ins, directories and other settings, with a project root and, in a
// linked worktree, the repo's git dir inferred where the block doesn't say.
// What the caller's environment sets wins over the block.
//
// It runs on the host, before the sandbox exists, so it works out the pane's
// account and workspace from Herdr, whether a handoff or the user started it.

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { agentForPane } from './agents.js';
import { onPath } from './exec.js';
import { codeDir, gitDirs, gitGuards, holdsHome, idAt, isDir, isLink, makeGuarded, projectOf, splitDirs, under } from './paths.js';
import { AccountBusyError } from './accounts.js';
import { withAccount } from './new-accounts.js';
import { shq } from './handoff.js';
import { claudeConfig, findHarness } from './srt/harness.js';
import { daemonSocket, dockerSocketPath } from './docker/start.js';
import { loadConfig, sandboxSettings, workspaceConfig, notSetUp, configDir, stateDir, sharedDirName, socketPath, SANDBOX_ALLOW, SANDBOX_BACKENDS } from './config.js';

// How each backend is started. Both take the same arguments and settings.
const BACKENDS = {
    srt: [process.execPath, fileURLToPath(new URL('./srt/launch.js', import.meta.url))],
    bwrap: [fileURLToPath(new URL('../sandbox/agent-sandbox.sh', import.meta.url))],
};
const PACKAGE = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
// What agent-sandbox.sh always puts on the sandbox PATH.
const SANDBOX_PATH = () => [join(homedir(), '.local/bin'), '/usr/local/bin', '/usr/bin', '/bin'];

/**
 * The arguments of `kronik sandbox` with `-w [name]` or `--worktree [name]`
 * before any `--`: { harness, dir, name, before, after }, or null without it.
 * `dir` is the workspace, `name` null when none is given, and `before` and
 * `after` the harness's own arguments around it.
 */
export function worktreeOption(argv, cwd) {
    const [harness, ...rest] = argv;
    // Only right after the harness: after `-w gizmo`, "fix src/x.js" is a prompt.
    const dir = workspaceDir(argv, cwd);
    if (namesDir(rest[0], cwd)) rest.shift();
    const end = rest.includes('--') ? rest.indexOf('--') : rest.length;
    const at = rest.findIndex((a, i) => i < end && (/^-w/.test(a) || a === '--worktree' || a.startsWith('--worktree=')));
    if (at < 0) return null;
    if (!isDir(dir)) throw new Error(`workspace not found: ${dir}`);
    const option = rest[at];
    const before = rest.slice(0, at);
    const after = rest.slice(at + 1);
    let name = /^(?:-w|--worktree)=?(.*)$/s.exec(option)[1];
    if (option === '-w' || option === '--worktree') name = at < end - 1 && !after[0].startsWith('-') ? after.shift() : null;
    // As from -w "$(a command that failed)".
    if (name === '') throw new Error('the worktree name after -w is empty');
    // It ends Kronik's arguments, as it does without -w.
    if (!before.length && after[0] === '--') after.shift();
    return { harness, dir, name, before, after };
}

/**
 * The main checkout that `-w` makes its worktree in, which is then the
 * workspace: from a subdirectory or another worktree, the sandbox couldn't
 * write there. Throws when there can be none, before anything has changed.
 */
function checkoutFor({ harness, dir, name }) {
    const git = gitDirs(real(dir));
    if (git && basename(git.common) === '.git') dir = dirname(git.common);
    // It has rules of its own for names, and hooks that need no git.
    else if (harness !== 'claude') throw new Error(`-w needs a git checkout, and ${dir} isn't in one`);
    if (harness !== 'claude' && name && (!/^[A-Za-z0-9][\w.-]*$/.test(name) || /\.\.|\.$|\.lock$/.test(name))) {
        throw new Error(`"${name}" can't name a worktree: use letters, digits, "_", "-" and single dots`);
    }
    // The sandbox makes it read-only, and would refuse it once it starts.
    if (real(dir) === real(PACKAGE)) throw new Error(`-w can't use ${dir}: this Kronik runs from it, so agents can't write there`);
    return dir;
}

/** The config of this pane's workspace: { config, ws }. Throws why there is none. */
function paneWorkspace(env) {
    if (env.HERDR_ENV !== '1' || !env.HERDR_PANE_ID) throw new Error('not in a Herdr pane, so there is no account to sandbox an agent with');
    const config = loadConfig();
    const workspace = herdr.getWorkspace(herdr.getPane(env.HERDR_PANE_ID).workspace_id);
    const ws = workspaceConfig(config, workspace);
    if (!ws) throw new Error(notSetUp(config, workspace));
    return { config, ws };
}

/**
 * The agent this process becomes in its pane, which gets an account if it has
 * none, a new one if none is free. With `worktree`, from worktreeOption(), it is the agent that is named,
 * if one is, and that must not be running anywhere else.
 */
async function paneAgent(env, config, ws, worktree) {
    try {
        const assign = (accounts) => agentForPane(env.HERDR_PANE_ID, { config, accounts, assign: true, start: { pid: process.pid, name: worktree?.name } });
        const { result: agent } = await withAccount(assign, { config, ws, accounts: converse.visibleAccounts() });
        if (agent) return agent;
    } catch (e) {
        if (e instanceof AccountBusyError) throw new Error(`can't start as ${worktree.name}: ${e.message}`);
        throw e;
    }
    throw new Error("this pane's XMPP account has no converse config");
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
    let names = [];
    try {
        names = readdirSync(accounts);
    } catch {
        // No logs yet.
    }
    const team = new Set(converse.agentAccounts(ws, converse.visibleAccounts()));
    for (const name of names) {
        const log = join(accounts, name, 'daemon.log');
        if (!team.has(name) || !existsSync(log) || !lstatSync(log).isFile()) continue;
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
    // Without this, agents take the missing Herdr for a fault in the sandbox.
    const commands = cli ? " Kronik's relay does what you may ask of Herdr: use `kronik rename`, `kronik tab`, `kronik tabs` and `kronik handoff`." : '';
    g.notes.push(
        `Herdr's socket is not mounted, on purpose: \`herdr\` reports its server as not running, and HERDR_ENV is unset.${commands} Don't try to reach Herdr another way; if a task needs more of it, tell the user.`,
    );
}

// Every agent of a workspace sees one dir to hand files to the others,
// read-only, with only its own part (its name) writable on top. It sits at its
// host path inside the sandbox too, so a posted path opens as it is.
function grantShared(g, agent) {
    const group = join(stateDir(), 'shared', sharedDirName(agent.ws.label));
    const own = join(group, agent.nick);
    mkdirSync(own, { recursive: true, mode: 0o700 });
    g.ref.push(group);
    g.rw.push(own);
    Object.assign(g.env, { SANDBOX_SHARED: group, SANDBOX_SHARED_OWN: own });
    g.notes.push(
        `To hand files (specs, diffs, logs, notes) to the other agents you coordinate with, write them under ${own} ($SANDBOX_SHARED_OWN) and post the full path; that dir is yours alone. The others' files are under ${group} ($SANDBOX_SHARED), one subdir each, and are READ-ONLY to you. Files there outlive this session but are not project history: anything durable belongs in the repo or the issue tracker.`,
    );
}

// Every checkout of a repo shares its memory, across Herdr workspaces that
// opt in. Outside a repo, the starting directory is the project.
function grantMemory(g, workspace) {
    const project = projectOf(workspace);
    const name = basename(project).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 80);
    const key = `${name}-${createHash('sha256').update(project).digest('hex')}`;
    const state = stateDir();
    mkdirSync(state, { recursive: true, mode: 0o700 });
    let dir = realpathSync(state);
    // The parent is normally hidden, but a user may have granted it through
    // rw_dirs. Refuse links which could redirect memory to other host files.
    for (const part of ['memory', key]) {
        dir = join(dir, part);
        if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
            throw new Error(`shared memory directory ${dir} is a symlink`);
        }
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (realpathSync(dir) !== dir) throw new Error(`shared memory directory ${dir} leads elsewhere`);
    }
    g.rw.push(dir);
    g.env.KRONIK_SHARED_MEMORY = dir;
    g.notes.push(
        `Project memory is shared with other agents at ${dir} ($KRONIK_SHARED_MEMORY). Read MEMORY.md there at session start if it exists, and consult the topic files as relevant. Save durable project learnings and user feedback as Markdown topic files and maintain the MEMORY.md index. Re-read the current files before updating them and preserve other agents' entries.`,
    );
    return dir;
}

/**
 * Docker, through a socket of the agent's own that lets it use only what it
 * made itself (see docker/policy.js), never the daemon's.
 */
function grantDocker(g, { account }) {
    const socket = dockerSocketPath(account);
    mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
    if (!g.readOnly(dirname(socket))) return;
    // Clients try BuildKit first otherwise, which the socket refuses.
    Object.assign(g.env, { DOCKER_HOST: `unix://${socket}`, DOCKER_BUILDKIT: '0' });
    g.notes.push(
        "Docker works through a socket of Kronik's ($DOCKER_HOST), which only lets you use containers, networks and volumes you made. You can bind the directories you have here, writable only where you can write yourself, and a missing one is made there. What a container writes as root belongs to root, and you may not be able to change or delete it from here: a container can. Git hooks stay read-only. For another directory, the user has to add it to `ref_dirs` or `rw_dirs` in Kronik's config. Privileged containers, the host's namespaces, added capabilities and BuildKit are refused, with a reason. Don't try to reach the Docker daemon another way; if a task needs more of it, tell the user.",
    );
}

const join2 = (sep, ...parts) => parts.filter(Boolean).join(sep);
// REF_DIRS and RW_DIRS are split at spaces, or at line breaks if they have
// any, which is how a dir with a space in its name gets through.
const joinDirs = (dirs) => (dirs.some((d) => /\s/.test(d)) ? dirs.map((d) => `${d}\n`).join('') : dirs.join(' '));

/** Whether agent-sandbox.sh takes an argument right after the harness as the workspace. */
const namesDir = (a, cwd) => Boolean(a) && !a.startsWith('-') && (a.includes('/') || a === '.' || a === '..' || isDir(resolve(cwd, a)));

/** The dir agent-sandbox.sh will take as the workspace. */
const workspaceDir = (args, cwd) => (namesDir(args[1], cwd) ? resolve(cwd, args[1]) : cwd);

// Claude alone can direct its native auto-memory to an alternate directory.
// Keep the user's explicitly supplied --settings, which may contain anything
// from model preferences to hooks. The injected note still explains memory.
function memoryArgs(args, explicitWorkspace, memory, g) {
    if (!memory || args[0] !== 'claude') return args;
    let i = explicitWorkspace ? 2 : 1;
    if (args[i] === '--') i++;
    const delimiter = args.indexOf('--', i);
    const options = args.slice(i, delimiter === -1 ? undefined : delimiter);
    if (options.some((arg) => arg === '--settings' || arg.startsWith('--settings='))) {
        g.warnings.push(`Claude has explicit --settings; set autoMemoryDirectory to ${memory} there to use its native auto memory with Kronik`);
        return args;
    }
    return [...args.slice(0, i), '--settings', JSON.stringify({ autoMemoryDirectory: memory }), ...args.slice(i)];
}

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

/**
 * The workspace's sandbox block as agent-sandbox.sh's settings, with what it
 * leaves out inferred from the checkout: the project root is the parent of
 * the repo's main checkout (see inferredRoot), and a git dir outside the
 * workspace, where its commits go, is writable: a linked worktree's, or that
 * of the checkout the workspace is a subdirectory of. The rest of that checkout
 * is read-only: without it, git would take every file there for deleted.
 *
 * With `start`, where a handoff said to start (see KRONIK_START_DIR), that is
 * the workspace, by name, and what is inferred from it comes back in `pinned`:
 * real paths, which must still be that when they are mounted. `known` has them
 * without `start` too.
 */
function settingsFrom(sb, env, dir, start) {
    if (!sb) return { set: {}, ref: [], rw: [], ro: [], pinned: [], known: [] };
    const set = {};
    for (const a of sb.allow) set[SANDBOX_ALLOW[a]] = '1';
    if (sb.skill_dirs.length) set.SKILL_DIRS = sb.skill_dirs.join(':');
    Object.assign(set, sb.env);
    dir = start ?? real(dir);
    const git = gitDirs(dir);
    const inferred = sb.project_root ? null : git && inferredRoot(git.common);
    const root = sb.project_root ?? inferred;
    // Read through a link that has just been put there?
    if (start && git && (!under(start, [git.top]) || (inferred && inferred !== dirname(dirname(git.common))))) throw movedError(start);
    const known = git ? [git.top, git.common, ...(inferred ? [inferred] : [])] : [];
    const pinned = start ? known : [];
    if (root) set.PROJECT_ROOT = root;
    const rw = [...sb.rw_dirs];
    // Named even when a writable dir holds it, since a read-only grant
    // inside that dir (Kronik's own code) may hold it too.
    // A repo at or above $HOME covers unrelated projects below it.
    const ofHome = git && basename(git.common) === '.git' && holdsHome(dirname(git.common));
    const ro = [];
    if (git && !ofHome && !tooBroad(git.common) && !under(git.common, [dir])) {
        rw.push(git.common);
        // Not where the user has it writable already.
        const writable = [...sb.rw_dirs, ...splitDirs(env.RW_DIRS ?? sb.env.RW_DIRS)].map(real);
        if (git.top !== dir && !tooBroad(git.top) && !under(git.top, writable)) ro.push(git.top);
    }
    // The caller's own settings win.
    for (const k of Object.keys(set)) if (env[k] !== undefined) delete set[k];
    return { set, ref: sb.ref_dirs, rw, ro, pinned, known };
}

/**
 * What the Docker proxy may bind from, as createPolicy()'s `roots`: `known`,
 * of which the first is the workspace, `readOnly` and `writable`. Another agent
 * may be swapping one for a link right now, and the backend checks only its own
 * mounts. So those of `known`, real paths already, are never resolved again:
 * idAt() gives nothing through a link.
 */
function bindRoots(known, readOnly, writable) {
    const roots = new Map();
    const add = (path, id, write) => id && !holdsHome(path) && roots.set(path, { path, id, ...((write || roots.get(path)?.writable) && { writable: true }) });
    for (const path of known) if (!idAt(path)) throw movedError(path);
    add(known[0], idAt(known[0]), true);
    const links = [];
    for (const [dirs, write] of [[readOnly, false], [writable, true]]) {
        for (const dir of dirs.filter(Boolean)) {
            const id = idAt(dir);
            if (id) add(dir, id, write);
            else if (known.includes(dir)) throw movedError(dir);
            else links.push([resolve(dir), write]);
        }
    }
    // The user may name one through a link of their own, not one in a
    // directory agents can write.
    const real = [...roots.keys()];
    for (const [link, write] of links) {
        if (under(link, real) || !existsSync(link)) continue;
        const path = realpathSync(link);
        add(path, idAt(path), write);
    }
    const canWrite = [...roots.values()].filter((root) => root.writable).map((root) => root.path);
    return [...roots.values()].map((root) => (root.writable ? { ...root, ...baseOf(root.path, canWrite) } : root));
}

/**
 * The checkout around a linked worktree, or around a repo's git dir, whose agents
 * could move that. Only when the agent can write the git dir: a container may
 * get at the rest of the checkout, which that lets it do as much to.
 */
function baseOf(dir, writable) {
    const git = gitDirs(dir);
    if (!git || basename(git.common) !== '.git' || !under(git.common, writable)) return {};
    const path = dirname(git.common);
    const id = path !== dir && under(dir, [path]) && !holdsHome(path) && idAt(path);
    return id ? { base: { path, id } } : {};
}

/** Git's own files in the directories an agent can write that must stay as they are, as createPolicy()'s `guards`. */
function bindGuards(roots) {
    const writable = roots.filter((r) => r.writable).map((r) => r.path);
    // The srt backend refuses to start with a link there. With the other, the agent can write the hooks itself.
    const guards = gitGuards(writable).filter(({ path }) => under(path, writable) && !isLink(path));
    guards.forEach(makeGuarded);
    return [...new Set(guards.map((g) => g.path))];
}

// What of $HOME agent-sandbox.sh mounts read-only on top of the directories
// asked for, which a test checks. The srt backend leaves such a directory as it is.
export const BWRAP_READ_ONLY = ['.local/bin', '.nvm', '.config/git', '.gitconfig', '.cache/ms-playwright', '.ssh', '.config/gh'];

/** What the sandbox has read-only wherever it is, as createPolicy()'s `readOnly`. */
function readOnlyPaths({ roots, harness, backend, state, env }) {
    // A directory asked for both ways is writable, but not one of RO_BINDS.
    const dirs = [env.PROJECT_ROOT, ...splitDirs(env.REF_DIRS)].filter(Boolean).map(real).filter((path) => !roots.some((r) => r.writable && r.path === path));
    const always = [
        ...(env.RO_BINDS ?? '').split(':'),
        ...(state ? [state, ...claudeConfig(state)] : []),
        harnessDir(harness, env),
        ...(backend === 'bwrap' ? BWRAP_READ_ONLY.map((p) => join(homedir(), p)).filter(existsSync) : []),
    ].filter(Boolean).map(real);
    return [...new Set([...always, ...dirs])];
}

/** The directory of the harness's own program, which the sandbox has read-only wherever it is, or null. */
function harnessDir(name, env) {
    try {
        return findHarness(name, (command) => onPath(command, env.PATH)).dir;
    } catch {
        return null; // The backend says that it isn't there.
    }
}

const movedError = (start) => new Error(`this agent was to start in ${start}, but something else is there now`);

/**
 * What `kronik sandbox` execs: { file, argv, env, warnings, notice, docker }, with
 * `docker` for startDockerProxy(), or null. `args` are
 * passed to the backend as they are (`claude -- --resume`), and `env`
 * is the caller's, with Kronik's grants added to the settings it already has.
 * Except `-w`: that is the worktree named after the agent, or the one named.
 */
export async function sandboxCommand(args, env = process.env) {
    // Where a handoff through the relay said to start: process.cwd() has no
    // links in it, so a directory that was swapped for a link since shows here.
    const start = env.KRONIK_START_DIR;
    if (start && process.cwd() !== start) {
        throw new Error(`this agent was to start in ${start}, but it is in ${process.cwd()}`);
    }
    const { config, ws } = paneWorkspace(env);
    // All that can be wrong with the config or the arguments shows here,
    // before the pane gets an account or a daemon starts.
    const block = sandboxSettings(config, ws.label);
    const backend = env.SANDBOX_BACKEND || (block?.backend ?? SANDBOX_BACKENDS[0]);
    if (!SANDBOX_BACKENDS.includes(backend)) throw new Error(`SANDBOX_BACKEND must be ${SANDBOX_BACKENDS.join(' or ')}`);
    const command = env.KRONIK_SANDBOX_SCRIPT ? [env.KRONIK_SANDBOX_SCRIPT] : BACKENDS[backend];
    const worktree = worktreeOption(args, process.cwd());
    const explicitWorkspace = Boolean(worktree) || namesDir(args[1], process.cwd());
    const dir = worktree ? checkoutFor(worktree) : workspaceDir(args, process.cwd());
    const workspace = real(dir);
    const mine = settingsFrom(block, env, workspace, start || undefined);
    const upstream = (env.ALLOW_DOCKER ?? mine.set.ALLOW_DOCKER) === '1' ? daemonSocket({ ...mine.set, ...env }) : null;
    const agent = await paneAgent(env, config, ws, worktree);
    const name = worktree && (worktree.name ?? agent.nick);
    // Claude makes the worktree itself, and the backend does for the others.
    const own = worktree?.harness === 'claude' ? ['--worktree', name] : [];
    if (worktree) args = [worktree.harness, dir, '--', ...worktree.before, ...own, ...worktree.after];
    const g = new Grants();
    const out = { ...env, ...mine.set };
    // The launcher sees to Claude's own state, which can't be read-only as a whole.
    const state = args[0] === 'claude' && real(out.CLAUDE_SANDBOX_HOME || out.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
    // Nor may Docker bind it: the sandbox hides some of what is in it.
    const [ro, known] = [mine.ro, mine.known].map((dirs) => dirs.filter((dir) => dir !== state));
    for (const dir of ro) g.readOnly(dir);
    const memory = block?.shared_memory && isDir(workspace) ? grantMemory(g, workspace) : null;
    await grantConverse(g, agent);
    grantKronik(g, agent);
    grantShared(g, agent);
    if (upstream) grantDocker(g, agent);

    // Never left over from the caller's shell: each comes from this pane's
    // account, or isn't set. And no way to Herdr or Docker's daemon, which the
    // relay and the Docker proxy make unneeded.
    for (const name of ['CONVERSE_SOCKET', 'CONVERSE_ACCOUNT', 'CONVERSE_ROOM', 'CONVERSE_OWNER', 'CONVERSE_LOG', 'SANDBOX_SHARED', 'SANDBOX_SHARED_OWN', 'KRONIK_SHARED_MEMORY', 'ALLOW_HERDR', 'KRONIK_START_DIR', 'SANDBOX_PINNED', 'SANDBOX_WORKTREE', 'ALLOW_DOCKER', 'DOCKER_SOCK']) {
        delete out[name];
    }
    Object.assign(out, g.env);
    if (worktree && worktree.harness !== 'claude') out.SANDBOX_WORKTREE = name;
    // It could still be swapped while the backend starts, so that checks too.
    if (start || memory) out.SANDBOX_PINNED = [...new Set([start || workspace, ...mine.pinned, ...(memory ? [memory] : [])])].join('\n');
    // What agents install with npm -g, one dir per Kronik workspace: that is
    // what opt-ins are set for, and an agent could leave a command there for
    // another with more of them. Not in npm-global, which all once shared.
    out.NPM_GLOBAL_DIR ||= join(out.SANDBOX_CACHE_HOME || join(homedir(), '.cache/agent-sandbox'), 'npm', sharedDirName(agent.ws.label));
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
    const roots = upstream && bindRoots([workspace, ...known], [out.PROJECT_ROOT, ...ro, ...splitDirs(out.REF_DIRS)], splitDirs(out.RW_DIRS));
    const docker = upstream && { account: agent.account, upstream, roots, readOnly: readOnlyPaths({ roots, harness: args[0], backend, state, env: out }), guards: bindGuards(roots) };
    if (upstream && (start || (dir === process.cwd() ? dir : workspace)) !== workspace) throw movedError(dir);
    // On the process Herdr finds in the pane: the srt backend's is Node.
    if (out.NO_HERDR_HINT !== '1' && ['claude', 'codex', 'opencode'].includes(args[0])) out.HERDR_AGENT = args[0];
    else delete out.HERDR_AGENT;
    return { file: command[0], argv: [...command, ...memoryArgs(args, explicitWorkspace, memory, g)], env: out, warnings: g.warnings, docker, notice: worktree ? `starting as ${agent.nick}, in the worktree ${name}` : null };
}
