#!/usr/bin/env node
// launch.js <claude|codex|opencode|crush> [workspace-dir] [--] [agent args...]
//
// Start a coding agent in Anthropic's Sandbox Runtime (SRT,
// github.com/anthropics/sandbox-runtime). Takes the same
// arguments and environment settings as sandbox/agent-sandbox.sh, whose head
// describes them, and refuses those it can't honour. Linux only so far.
//
// It stays the agent's parent: SRT gives the sandbox a terminal session of its
// own, so the agent isn't told when the window is resized, or the job resumed,
// unless we pass it on.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { NetworkConfig, SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { idAt, isDir, splitDirs } from '../paths.js';
import { LINUX_ONLY, sandboxRuns } from '../config.js';
import { exitOf, messageOf } from '../json.js';
import { Policy, grantSystem, type Launch } from './policy.js';
import { HARNESSES, findHarness, grantSkills, isHarness } from './harness.js';
import { grantDocker, grantGpg, grantGui, grantSsh, grantToolchain, makeTmp, onPath, protectGit, warnOfOpenX } from './host.js';

const USAGE = 'usage: kronik sandbox <claude|codex|opencode|crush> [workspace-dir] [--] [agent args...]';
const WORKTREE_SCRIPT = new URL('../../sandbox/worktree.sh', import.meta.url);
const PROVIDER_KEYS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY'];
// Settings of agent-sandbox.sh that this one has no answer to.
const ONLY_BWRAP = ['GUI_X11', 'GUI_GPU', 'GUI_PROFILE', 'GUI_PROFILE_COPY', 'GUI_DBUS', 'ALLOW_HERDR'];

const warn = (message: string): void => void process.stderr.write(`${message}\n`);
const quote = (s: string): string => `'${String(s).replaceAll("'", `'\\''`)}'`;

/** The workspace and the agent's arguments: the first is a dir when it's spelled like a path or names one. */
export function parseArgs(args: readonly string[], cwd: string): { harness?: string; workspace: string; args: string[] } {
    const [harness, ...rest] = args;
    let workspace = cwd;
    if (rest[0] && !rest[0].startsWith('-') && (rest[0].includes('/') || rest[0] === '.' || rest[0] === '..' || isDir(resolve(cwd, rest[0])))) {
        workspace = resolve(cwd, rest.shift()!);
    }
    if (rest[0] === '--') rest.shift();
    if (!isDir(workspace)) throw new Error(`workspace not found: ${workspace}`);
    return { harness, workspace: realpathSync(workspace), args: rest };
}

/**
 * SANDBOX_PINNED: the workspace, and directories inferred from it, one a line.
 * Each must be at that very path, with no link on the way: another agent may
 * be able to swap one for a link while this starts.
 */
function checkPinned(pinned: readonly string[], workspace: string): void {
    if (!pinned.length) return;
    if (workspace !== pinned[0]) throw new Error(`the workspace has moved: it was to be ${pinned[0]}, and is ${workspace}`);
    for (const p of pinned) {
        if (!existsSync(p) || realpathSync(p) !== p) throw new Error(`${p} has moved since this agent was to start there`);
    }
}

/** The directories the user names. Returns those to point the agent at. */
function grantDirs({ policy, env, workspace }: Launch): string[] {
    const dirs: string[] = [];
    const add = (dir: string) => dirs.includes(dir) || dirs.push(dir);
    const wantDir = (what: string, d: string) => {
        if (existsSync(d) && !isDir(d)) throw new Error(`${what} isn't a directory: ${d}`);
        return d;
    };
    if (env.PROJECT_ROOT) add(policy.readOnly(wantDir('PROJECT_ROOT', env.PROJECT_ROOT), 'PROJECT_ROOT'));
    for (const d of splitDirs(env.REF_DIRS)) add(policy.readOnly(wantDir('REF_DIRS entry', d), 'REF_DIRS entry'));
    for (const p of (env.RO_BINDS ?? '').split(':').filter(Boolean)) policy.readOnly(p, 'RO_BINDS entry', { protect: true });
    policy.writable(workspace, 'workspace');
    const rw = splitDirs(env.RW_DIRS).map((d) => policy.writable(wantDir('RW_DIRS entry', d), 'RW_DIRS entry'));
    rw.forEach(add);
    protectGit(policy, [workspace, ...rw]);
    return dirs;
}

interface NoteOptions extends Launch {
    tmp: string;
    ssh: boolean;
    gh: boolean;
    gui: boolean;
    /** What the harness's adapter has to say. */
    stateNote: string;
}

/** What the agent is told about the sandbox. */
function noteFor({ env, workspace, tmp, ssh, gh, gui, stateNote }: NoteOptions): string {
    if (env.SANDBOX_NOTE === '') return '';
    const push = ssh
        ? ` ssh authenticates through a forwarded agent socket, so git push works, but you cannot read or copy the key itself.${gh ? ' gh is logged in, so gh pr create works.' : ' gh is not logged in, so leave opening PRs to the human operator.'}`
        : ' Your ~/.ssh is not mounted and no ssh agent is reachable, so you cannot push over an ssh remote or open a PR; commit locally and leave pushing to the human operator.';
    const browser = gui
        ? ' A real browser CAN run inside this sandbox and its window appears on the human operator\'s screen, so headed browser testing is available to you. The display is Wayland and no X server is reachable; if an older browser dies with "Missing X server or $DISPLAY", relaunch it with --ozone-platform=wayland. The browser profile lives in the throwaway home, so it has none of the operator\'s logins and is discarded on exit; D-Bus errors at startup are expected and harmless. To drive a browser over CDP, start it yourself with --remote-debugging-port=9222 and connect to http://127.0.0.1:9222.'
        : ' There is no display, so a browser can only run headless, and Chromium only with its own sandbox off (--no-sandbox, as Playwright runs it). A browser window must be opened on the host by the human operator.';
    const note =
        env.SANDBOX_NOTE ??
        `You are running inside a sandbox (Anthropic Sandbox Runtime, on bubblewrap) for safety. Your working directory (${workspace}) and the selected agent state are writable and persist after this session; use the workspace for durable project files.${stateNote} Use ${tmp} ($TMPDIR) for scratch and handoff files: it is private to this launch, has the same path on the host, and persists. The rest of /tmp and of your home directory is in memory: writes there succeed but are discarded when the session ends, and the human operator can't see them. Additional reference directories are READ-ONLY: read them freely, but writes there will fail. Everything else is not mounted, so most of the host (other projects, ~/.aws) is unavailable. The git hooks of your checkout are read-only too.${push}${browser} Permission prompts are disabled because the sandbox, not the prompts, is the safety boundary.`;
    return [note, env.SANDBOX_NOTE_EXTRA].filter(Boolean).join(' ');
}

function agentEnv({ policy, env, harness, home, tmp }: Launch & { harness: string; tmp: string }): Record<string, string> {
    const out: Record<string, string> = {
        HOME: home,
        USER: env.USER || userInfo().username,
        TERM: env.TERM || 'xterm-256color',
        COLORTERM: env.COLORTERM || 'truecolor',
        LANG: env.LANG || 'C.UTF-8',
        PATH: [...new Set(policy.path)].join(':'),
        TMPDIR: tmp,
        SANDBOX_HOST_TMP: tmp,
        ...policy.env,
    };
    const passed = (env.PASS_ENV ?? '').split(/\s+/).filter(Boolean);
    for (const name of passed) {
        if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error(`invalid PASS_ENV name: ${name}`);
        const value = env[name];
        if (value === undefined) throw new Error(`PASS_ENV variable is unset: ${name}`);
        out[name] = value;
    }
    const dropped = PROVIDER_KEYS.filter((k) => env[k] && !passed.includes(k));
    if (dropped.length) warn(`note: ${dropped.join(' ')} is set here but doesn't reach the sandbox; add it to PASS_ENV if ${harness} needs it.`);
    return out;
}

/**
 * Shell lines that end the sandbox unless each pinned path is a mount of what
 * is there now. Only in the sandbox can this be known: bwrap looks paths up by
 * name, and a swap on the host can't change a mount that is made. The id alone
 * won't do: through a link, the mount is made elsewhere, and the name may show
 * the right directory again, in the mount of the one around it.
 */
function mountChecks(policy: Policy): string[] {
    const paths = policy.pinnedGrants();
    if (!paths.length) return [];
    const inMountinfo = (p: string) => p.replace(/[ \t\n\\]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`);
    return [
        // Not the agent's PATH, which has directories agents can write.
        'mounted() { [ "$(PATH=/usr/bin:/bin stat -c %d:%i "$1")" = "$2" ] || return 1',
        'while read -r _ _ _ _ at _; do [ "$at" != "$3" ] || return 0; done < /proc/self/mountinfo; return 1; }',
        ...paths.map((p) => {
            const id = idAt(p);
            if (!id) throw new Error(`${p} has moved since this agent was to start there`);
            return `mounted ${quote(p)} ${id} ${quote(inMountinfo(p))} || { echo ${quote(`kronik sandbox: ${p} has moved while the sandbox started`)} >&2; exit 1; }`;
        }),
    ];
}

/**
 * The script the sandbox starts with: puts the policy's links and copies in the
 * empty home and /run, then becomes the agent. It's read from the launch's own
 * temporary directory, and removes itself and the copies.
 */
function writeStart({ policy, workspace, tmp }: Launch & { tmp: string }, argv: readonly string[]): string {
    const dir = join(tmp, '.sandbox-start');
    mkdirSync(dir, { mode: 0o700 });
    const lines = [...mountChecks(policy), 'mask=$(umask); umask 077'];
    let n = 0;
    for (const [path, contents] of policy.copies) {
        // Into a dir the user has mounted there, it would write to the host.
        if (policy.hasHosts(path)) continue;
        writeFileSync(join(dir, `${n}`), contents, { mode: 0o600 });
        lines.push(`mkdir -p ${quote(join(path, '..'))} && cp ${quote(join(dir, `${n++}`))} ${quote(path)}`);
    }
    // Shortest first, as one may lead to what is asked for inside it. Nothing
    // the sandbox has at that path already is replaced.
    for (const [path, target] of [...policy.links].sort(([a], [b]) => a.length - b.length)) {
        if (policy.hasHosts(path)) continue;
        const below = policy.needed.has(path) && policy.grantBelow(path);
        if (below)
            throw new Error(
                `${target} can't take the place of ${path} in the sandbox, as ${below} is mounted inside it. Keep what links to that in ${target} itself`,
            );
        lines.push(`[ -e ${quote(path)} ] || [ -L ${quote(path)} ] || { mkdir -p ${quote(join(path, '..'))} && ln -s ${quote(target)} ${quote(path)}; }`);
    }
    lines.push(`rm -rf ${quote(dir)}`, 'umask "$mask"', 'unset HERDR_AGENT mask', `cd ${quote(workspace)} || exit 1`, `exec ${argv.map(quote).join(' ')}`);
    writeFileSync(join(dir, 'start'), `${lines.join('\n')}\n`, { mode: 0o600 });
    return `exec /bin/sh ${quote(join(dir, 'start'))}`;
}

/** SRT, from Kronik's own install, or that of the `kronik` on PATH, when a linked checkout has no dependencies. */
async function loadSrt(env: NodeJS.ProcessEnv): Promise<typeof SandboxManager> {
    const name = '@anthropic-ai/sandbox-runtime';
    const want = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).dependencies[name];
    const cli = onPath('kronik', env.PATH);
    for (const from of [import.meta.url, ...(cli ? [pathToFileURL(realpathSync(cli))] : [])]) {
        let file: string;
        try {
            file = createRequire(from).resolve(name);
        } catch {
            continue;
        }
        // How its mounts are ordered matters to the policy, so only the version tested.
        const { version } = JSON.parse(readFileSync(join(file, '../../package.json'), 'utf8'));
        if (version === want) return (await import(pathToFileURL(file).href)).SandboxManager;
    }
    throw new Error(
        `${name} ${want} isn't installed. Run \`npm install\` in Kronik's checkout, or \`npm install -g kronik\`. Or set "backend": "bwrap" in the sandbox block of Kronik's config`,
    );
}

async function wrap(SRT: typeof SandboxManager, { policy, env }: Launch, command: string): Promise<string> {
    const bwrapPath = env.BWRAP_BIN || onPath('agent-bwrap', env.PATH) || onPath('bwrap', env.PATH);
    if (!bwrapPath) throw new Error('bwrap is not installed or not on PATH');
    // SRT also protects files by name in its working directory (.bashrc,
    // .mcp.json, .vscode), with placeholders for those that aren't there. In a
    // checkout git lists those as untracked and `git add -A` fails on them, so
    // SRT works from a directory of no interest, and the policy says what is
    // protected (see protectGit).
    process.chdir('/usr');
    // Without allowed domains the network is the host's, as it is for
    // agent-sandbox.sh. That needs updateConfig: initialize() starts SRT's
    // filtering proxies, which nothing here would use. SRT's type has the lists
    // of domains as required, but an empty one would block everything.
    SRT.updateConfig({
        network: { allowAllUnixSockets: true } as NetworkConfig,
        filesystem: policy.filesystem(),
        // SRT lets every sandbox write here, so two could meet in it.
        credentials: { files: [{ path: '/tmp/claude', mode: 'deny' }], envVars: [] },
        allowNestedUserNamespaces: policy.nestedNamespaces,
        bwrapPath: realpathSync(bwrapPath),
    });
    return SRT.wrapWithSandbox(command, '/bin/bash');
}

/** Every process under `pid`, as the host sees them. */
function descendants(pid: number): number[] {
    try {
        return readdirSync(`/proc/${pid}/task`)
            .flatMap((t) => readFileSync(`/proc/${pid}/task/${t}/children`, 'utf8').split(' ').filter(Boolean).map(Number))
            .flatMap((child) => [child, ...descendants(child)]);
    } catch {
        return []; // It ended.
    }
}

/**
 * Resolves to the exit code. bash keeps the descriptor `hold` open until the
 * sandbox ends, and from the agent, which could let go of the lock on it.
 */
function runSandboxed(command: string, env: Record<string, string>, hold?: number): Promise<number | null> {
    return new Promise((done, failed) => {
        const held = hold === undefined ? command : `{ ${command}\n} 3>&-`;
        const child = spawn('/bin/bash', ['-c', held], { stdio: ['inherit', 'inherit', 'inherit', ...(hold === undefined ? [] : [hold])], env });
        // SIGCONT too: an agent that suspends itself on ctrl+z can't stop the
        // job it's in. The user's next ctrl+z does, and `fg` then wakes us.
        for (const signal of ['SIGWINCH', 'SIGCONT'] as const) {
            process.on(signal, () => {
                for (const pid of child.pid ? descendants(child.pid) : []) {
                    try {
                        process.kill(pid, signal);
                    } catch {
                        // It ended.
                    }
                }
            });
        }
        // The terminal sends these to the sandbox too: wait for it to end.
        for (const signal of ['SIGINT', 'SIGQUIT'] as const) process.on(signal, () => {});
        for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal));
        child.on('error', failed);
        child.on('exit', (code, signal) => done(signal ? 1 : code));
    });
}

export async function launch(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<number | null> {
    const { harness, workspace, args } = parseArgs(argv, process.cwd());
    if (harness === undefined || !isHarness(harness)) throw Object.assign(new Error(`unsupported agent: ${harness}\n${USAGE}`), { exit: 2 });
    if (!sandboxRuns()) throw new Error(LINUX_ONLY);
    const refused = ONLY_BWRAP.filter((name) => env[name] && env[name] !== '0');
    if (refused.length)
        throw new Error(
            `the srt backend doesn't support ${refused.join(', ')}. Unset ${refused.length > 1 ? 'them' : 'it'}, or set "backend": "bwrap" in the sandbox block of Kronik's config`,
        );
    const SRT = await loadSrt(env);

    const home = homedir();
    const pinned = (env.SANDBOX_PINNED ?? '').split('\n').filter(Boolean);
    checkPinned(pinned, workspace);
    const policy = new Policy(pinned);
    const adapter = HARNESSES[harness];
    const ctx: Launch = { policy, env, home, workspace, warn, cache: env.SANDBOX_CACHE_HOME || join(home, '.cache/agent-sandbox') };
    const program = findHarness(harness, (name) => onPath(name, env.PATH));
    grantSystem(policy);
    const dirs = grantDirs(ctx);
    const { skills, alongside, hold, note } = adapter.grant({ ...ctx, dirs, args });
    // Also when it's in the writable state, as Codex's own installer has it.
    policy.readOnly(program.dir, `${harness}'s directory`);
    grantToolchain(ctx);
    grantSkills(ctx, skills);
    grantDocker(ctx);
    const gui = grantGui(ctx);
    warnOfOpenX(ctx);
    grantGpg(ctx);
    const { ssh, gh } = grantSsh(ctx);
    const tmp = makeTmp(harness, ctx);
    policy.writable(tmp, 'temporary directory');
    warn(`Sandbox $TMPDIR is available on the host at: ${tmp}`);

    const agentArgs = adapter.args({ dirs, note: noteFor({ ...ctx, tmp, ssh, gh, gui, stateNote: note ?? '' }), skip: env.NO_SKIP !== '1', args });
    const childEnv = agentEnv({ ...ctx, harness, tmp });
    // Herdr reads which agent a pane runs from this, on the host's side of it.
    if (env.NO_HERDR_HINT !== '1' && harness !== 'crush') childEnv.HERDR_AGENT = harness;
    const inWorktree = env.SANDBOX_WORKTREE ? ['/bin/sh', '-c', readFileSync(WORKTREE_SCRIPT, 'utf8'), 'sh', env.SANDBOX_WORKTREE] : [];
    const command = await wrap(SRT, ctx, writeStart({ ...ctx, tmp }, [...inWorktree, program.file, ...agentArgs]));
    const stop = alongside?.();
    try {
        return await runSandboxed(command, childEnv, hold);
    } finally {
        stop?.();
        SRT.cleanupAfterCommand();
    }
}

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
    try {
        process.exitCode = await launch(process.argv.slice(2), process.env);
    } catch (e) {
        warn(`kronik sandbox: ${messageOf(e)}`);
        process.exitCode = exitOf(e) ?? 1;
    }
}
