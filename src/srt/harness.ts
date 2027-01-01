// What each harness needs of a sandbox: its state, what of that is protected,
// its skills, and its command line (see Adapter).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keepLogin, prepare, type LoginKind } from '../../sandbox/login.mjs';
import { holdsHome, isDir, isLink } from '../paths.js';
import { codeOf, messageOf } from '../json.js';
import { CODEX_OWN_DIRS, CODEX_OWN_FILES, lock, takeCodexHome } from './codex-home.js';
import type { Launch, Policy } from './policy.js';

/** A launch, with the directories the agent is pointed at. */
interface HarnessLaunch extends Launch {
    dirs: readonly string[];
    /** The user's own arguments for the agent. */
    args: readonly string[];
}

interface Granted {
    /** Its skill directories. */
    skills: string[];
    /** Called as the sandbox starts. Returns what to call once it has ended, if anything. */
    alongside?: () => (() => void) | undefined;
    /** A descriptor to keep open for as long as the sandbox runs, also when we are killed. */
    hold?: number;
    /** For the agent. */
    note?: string;
}

interface ArgsOptions {
    dirs: readonly string[];
    /** What to tell the agent, or "" for nothing. */
    note: string;
    /** Whether it is to ask for no permissions. */
    skip: boolean;
    /** The user's own. */
    args: string[];
}

interface Adapter {
    grant(ctx: HarnessLaunch): Granted;
    /** The arguments after the program's name. */
    args(options: ArgsOptions): string[];
}

export type HarnessName = 'claude' | 'codex' | 'opencode' | 'crush';

const CLAUDE_JSON = fileURLToPath(new URL('../../sandbox/claude-json.mjs', import.meta.url));

/** A state directory, writable, and at `inside`, where the harness looks, when that is another path. */
function stateDir(policy: Policy, dir: string, inside: string): string {
    mkdirSync(dir, { recursive: true });
    const path = policy.writable(dir, 'agent state');
    if (inside !== path) {
        policy.links.set(inside, path);
        policy.needed.add(inside);
    }
    return path;
}

const sharedSkills = (home: string): string[] => [join(home, '.agents/skills')];

/** Names what is kept for a workspace dir in the cache, as agent-sandbox.sh does. */
export const workspaceKey = (dir: string): string => `${basename(dir)}-${createHash('sha256').update(dir).digest('hex').slice(0, 12)}`;

// --- Claude Code and Codex: a state directory of the sandbox's own -----------

// The sandbox has a ~/.claude or ~/.codex of its own, in memory, with entries of
// the host's mounted in it. Sharing the directory, with read-only mounts over
// what the user's next Claude would run or obey, isn't enough: a program on the
// host that replaces such a file, as Claude does with settings.json, takes the
// mount away, and the agent could add a hook there and so have a way out. In a
// directory of the sandbox's own, a mount stays. An entry is read-only unless
// it's named here, so what a later version keeps there is too.

/**
 * What the sandbox makes of an entry of the state directory:
 * - dir, file: the host's, writable
 * - login: a copy that is kept the same as the host's (see login.mjs)
 * - copied: a copy, gone when the sandbox ends
 * - private: nothing, the sandbox starts without
 * - config: the host's, read-only, and never a link
 * - skills: the same, but a link may do (see grantSkills)
 * - other: the host's, read-only
 */
type Entry = 'dir' | 'file' | 'login' | 'copied' | 'private' | 'config' | 'skills' | 'other';

interface PrivateState {
    /** Whose it is. */
    who: string;
    /** The host's directory. */
    given: string;
    /** The setting that names another. */
    setting: string;
    entry: (name: string) => Entry;
    /** The host's entries that are writable, made when they aren't there: directories, and files with what is in a new one. */
    dirs: readonly string[];
    files: Record<string, string>;
}

/** Give the sandbox its own state directory, with what it has of the host's (see above). Returns the host's. */
function privateState({ policy, workspace, warn }: Launch, { who, given, setting, entry, dirs, files }: PrivateState): string {
    mkdirSync(given, { recursive: true });
    const state = realpathSync(given);
    if (state === workspace)
        throw new Error(
            `the workspace can't be ${state}, ${who}'s own state, which the sandbox has only parts of. Start in a directory inside one of its own, such as ${join(state, 'skills/mine')}`,
        );
    if (policy.granted(state) === 'rw')
        warn(
            `WARNING: ${state} can't be made writable as a whole, so what an agent adds at its top is gone when it ends. Name the directories inside it instead.`,
        );
    for (const name of readdirSync(state)) {
        if (entry(name) === 'login' && policy.granted(join(state, name)))
            throw new Error(`${join(state, name)} can't be mounted by itself: the sandbox has a copy of ${who}'s login that is kept the same as yours`);
    }
    policy.private(state, 'agent state');
    for (const name of dirs) if (!isLink(join(state, name)) && !existsSync(join(state, name))) mkdirSync(join(state, name), { recursive: true }); // Another launch may just have.
    for (const [name, text] of Object.entries(files)) {
        try {
            writeFileSync(join(state, name), text, { flag: 'wx', mode: 0o600 });
        } catch (e) {
            if (codeOf(e) !== 'EEXIST') throw e; // There, or another launch just made it.
        }
    }
    for (const name of readdirSync(state)) {
        const path = join(state, name);
        const stat = lstatSync(path, { throwIfNoEntry: false });
        const kind = entry(name);
        if (!stat || kind === 'private' || kind === 'login') continue;
        if (stat.isSymbolicLink()) {
            if (kind === 'config')
                throw new Error(
                    `${path} is a symlink and cannot be protected in shared ${who} state. Use a regular file or directory, or set ${setting} to separate state.`,
                );
            // grantSkills sees to where that leads.
            if (kind !== 'skills') policy.links.set(path, readlinkSync(path));
        } else if (!stat.isFile() && !stat.isDirectory()) continue;
        // What the user asked for stands, but for making the configuration writable.
        else if (policy.granted(path) && kind !== 'config' && kind !== 'skills') continue;
        else if (kind === 'dir' || kind === 'file') policy.writable(path);
        else if (kind === 'copied') policy.copies.set(path, readFileSync(path));
        else policy.readOnly(path);
    }
    return state;
}

/** Give the sandboxes the login in `state` as a directory they share (see login.mjs). */
function shareLogin(
    { policy, cache, warn }: Launch,
    state: string,
    kind: LoginKind,
    file: string,
): { login: string; alongside: NonNullable<Granted['alongside']> } {
    const who = kind === 'claude' ? 'Claude' : 'Codex';
    const top = join(cache, `${kind}-login`);
    mkdirSync(top, { recursive: true, mode: 0o700 });
    const login = join(realpathSync(top), workspaceKey(state), 'login');
    prepare(state, login, kind);
    // Both, so that no agent can put another directory in its place.
    policy.writable(dirname(login), `${who}'s login`);
    policy.writable(login, `${who}'s login`);
    // Codex follows it. With Claude, it's for what else reads the file.
    policy.links.set(join(state, file), join(login, file));
    const alongside = () => {
        try {
            return keepLogin(state, login, kind);
        } catch (e) {
            warn(`WARNING: ${who}'s login in the sandbox isn't kept the same as yours (${messageOf(e)}), so one of the two may have to log in again`);
            return undefined;
        }
    };
    return { login, alongside };
}

// --- Claude Code -------------------------------------------------------------

// What Claude writes, for the host to keep.
export const CLAUDE_DIRS = [
    'agent-memory',
    'backups',
    'cache',
    'debug',
    'downloads',
    'file-history',
    'ide',
    'paste-cache',
    'plans',
    'projects',
    'state',
    'statsig',
    'tasks',
    'teams',
    'telemetry',
    'todos',
    'uploads',
];
// What it replaces, which a mount doesn't let it, and the host can do without.
const CLAUDE_COPIED = ['.last-cleanup', '.last-update-result.json', 'gh-pr-status-cache.json', 'mcp-needs-auth-cache.json', 'stats-cache.json'];
// What it both writes and runs without asking, its background service, locks,
// files on their way to replacing another, and the status of the user's own
// sessions: the sandbox starts without.
const CLAUDE_PRIVATE =
    /^(sessions|shell-snapshots|session-env|rm-guard|jobs|chrome|daemon(\.(lock|log|status\.json))?|.*\.lock|.*\.lock\.owner|.*\.tmp(\..*)?)$/;
// What the user configures, which an agent of before may have made a link.
const CLAUDE_CONFIG =
    /^(settings\.json|settings\.local\.json|daemon\.json|CLAUDE\.md|hooks|skills|plugins|agents|commands|rules|output-styles|workflows|local|scripts|bin|.*\.(sh|bash|py|js|mjs|cjs|ts))$/;

/** What the sandbox makes of an entry of ~/.claude. agent-sandbox.sh's claude_entry says the same, which a test checks. */
export function claudeEntry(name: string): Entry {
    if (CLAUDE_DIRS.includes(name)) return 'dir';
    if (name === 'history.jsonl') return 'file';
    if (name === '.credentials.json') return 'login';
    if (CLAUDE_COPIED.includes(name)) return 'copied';
    if (CLAUDE_PRIVATE.test(name)) return 'private';
    return CLAUDE_CONFIG.test(name) ? 'config' : 'other';
}

const COMMAND = /"(?:command|[A-Za-z]+Helper|awsAuthRefresh|awsCredentialExport|gcpAuthRefresh)"\s*:\s*"(?:[^"\\]|\\.)*"|"args"\s*:\s*\[[^\]]*\]/g;
const PATH_IN_COMMAND = /(?:~|\$HOME|\$\{HOME\}|\$CLAUDE_CONFIG_DIR|\$\{CLAUDE_CONFIG_DIR\})?\/[^\]\s"'\\;|&()<>]*/g;

/** Warn of what the settings' commands (hooks, the status line, key helpers) run from where the agent writes. */
function checkCommands({ home, warn }: Launch, state: string): void {
    const inside = join(home, '.claude');
    const names = new Set<string>();
    for (const file of ['settings.json', 'settings.local.json']) {
        if (!existsSync(join(state, file))) continue;
        for (const command of readFileSync(join(state, file), 'utf8').match(COMMAND) ?? []) {
            for (const word of command.match(PATH_IN_COMMAND) ?? []) {
                const path = resolve(
                    word.replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, home).replace(/^(\$CLAUDE_CONFIG_DIR|\$\{CLAUDE_CONFIG_DIR\})(?=\/)/, inside),
                );
                const dir = [inside, state].find((d) => path.startsWith(`${d}/`));
                if (dir) names.add(path.slice(dir.length + 1).split('/')[0]);
            }
        }
    }
    for (const name of names) {
        if (claudeEntry(name) === 'dir')
            warn(
                `WARNING: Claude's settings run something in ${inside}/${name}, which Claude writes to, so a sandboxed agent can change it. Move it to ${inside}/hooks.`,
            );
    }
}

/** The sandbox's own ~/.claude. Returns the host's directory. */
function claudeState(ctx: Launch): string {
    const { policy, env, home } = ctx;
    const inside = join(home, '.claude');
    const given = env.CLAUDE_SANDBOX_HOME || inside;
    const old = join(given, '.config.json');
    // Also a link that leads nowhere: an agent may be able to make what it leads to.
    if (isLink(old) || (existsSync(old) && !isDir(old))) {
        throw new Error(`Claude uses ${old} instead of ~/.claude.json. If you didn't make it, an agent may have: check the MCP servers in it, and remove it.`);
    }
    const state = privateState(ctx, {
        who: 'Claude',
        given,
        setting: 'CLAUDE_SANDBOX_HOME',
        entry: claudeEntry,
        dirs: CLAUDE_DIRS,
        files: { 'history.jsonl': '' },
    });
    if (inside !== state) {
        policy.links.set(inside, state);
        policy.needed.add(inside);
    }
    // Claude names its status file after its pid, which is the same in every
    // sandbox, so in a shared directory they would overwrite each other's.
    if (env.CLAUDE_SANDBOX_SESSIONS) policy.links.set(join(state, 'sessions'), policy.writable(env.CLAUDE_SANDBOX_SESSIONS, "Claude's status directory"));
    checkCommands(ctx, state);
    return state;
}

/**
 * The sandbox's own .claude.json, kept between launches and brought up to date
 * with the host's (see claude-json.mjs). Agents running at once in a workspace
 * dir would write over each other's, so each takes the first copy that is
 * free. The lock is the one agent-sandbox.sh takes.
 */
function claudeJson({ policy, home, cache, workspace, dirs, warn }: HarnessLaunch): void {
    const dir = join(cache, 'claude-json');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const base = join(realpathSync(dir), workspaceKey(workspace));
    let copy = `${base}.json`;
    for (let n = 2; ; n++) {
        const locked = lock(`${copy}.lock`);
        if (typeof locked === 'number') break;
        if (locked === null) {
            warn(
                `note: ${copy}.lock can't be locked, so agents running at once in this workspace share Claude's .claude.json and may lose what it remembers there.`,
            );
            break;
        }
        copy = `${base}-${n}.json`;
    }
    if (isLink(copy)) rmSync(copy);
    // A new one starts with what the first remembers, the folders trusted there
    // above all. claude-json.mjs starts over from one it caught half written.
    if (copy !== `${base}.json` && !existsSync(copy) && existsSync(`${base}.json`) && !isLink(`${base}.json`)) copyFileSync(`${base}.json`, copy);
    const { status } = spawnSync(process.execPath, [CLAUDE_JSON, join(home, '.claude.json'), copy, ...dirs], {
        cwd: home,
        stdio: ['ignore', 'ignore', 'inherit'],
    });
    if (status !== 0) throw new Error(`can't bring Claude's ${copy} up to date`);
    policy.links.set(join(home, '.claude.json'), policy.writable(copy, "Claude's .claude.json"));
}

const CLAUDE_NOTE =
    ' Of ~/.claude, only what Claude Code itself keeps there, such as projects, persists: its configuration is read-only, and anything new at its top is discarded.';

const claude: Adapter = {
    grant(ctx) {
        const { env } = ctx;
        if (env.CLAUDE_CONFIG_DIR && !env.CLAUDE_SANDBOX_HOME) {
            throw new Error(
                "CLAUDE_CONFIG_DIR is set, which the srt backend can't sandbox yet: Claude keeps its .claude.json in there. Unset it, or set the sandbox's backend to bwrap",
            );
        }
        const state = claudeState(ctx);
        claudeJson(ctx);
        const { login, alongside } = shareLogin(ctx, state, 'claude', '.credentials.json');
        ctx.policy.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = login;
        return { skills: [join(state, 'skills')], alongside, note: CLAUDE_NOTE };
    },
    args: ({ dirs, note, skip, args }) => [
        ...(skip ? ['--dangerously-skip-permissions'] : []),
        ...(note ? ['--append-system-prompt', note] : []),
        // With "=": --add-dir takes every word after it, a prompt included.
        ...dirs.map((d) => `--add-dir=${d}`),
        ...args,
    ],
};

// --- Codex -------------------------------------------------------------------

// clap binds an option to the subcommand it follows. These two take the
// options of the bare command; the others have interfaces that reject them.
const CODEX_INTERACTIVE = ['resume', 'fork'];
const CODEX_OTHER = (
    'exec e review apply a login logout mcp mcp-server proto debug cloud completion help agents plugin app-server remote-control ' +
    'update doctor sandbox queue archive unarchive delete migrate-rollouts migrate-nfs-db exec-server features'
).split(' ');

// The logins of MCP servers and gateways, with their locks: Codex writes them in place.
const CODEX_DIRS = ['mcp-oauth-locks', 'secrets'];
const CODEX_FILES = { '.credentials.json': '{}' };
const CODEX_COPIED = [
    '.personality_migration',
    '.sandbox_migration',
    'installation_id',
    'mention_usage.json',
    'models_cache.json',
    'slash_command_usage.json',
    'version.json',
];
// Its databases, sockets, locks and scratch files, of which the sandbox has its own or none.
const CODEX_PRIVATE =
    /^(.*\.sqlite(-(shm|wal|journal))?|sqlite|db-backups|app-server-control|app-server-daemon|ipc|cache|\.?tmp|shell_snapshots|thread-writer-locks|tui-thread-reference-capabilities|\.auth-.*|.*\.lock|.*\.tmp(\..*)?)$/;
const CODEX_CONFIG =
    /^(.*\.toml|hooks\.json|hooks|AGENTS\.md|AGENTS\.override\.md|agents|rules|prompts|plugins|packages|themes|\.env|scripts|bin|.*\.(sh|bash|py|js|mjs|cjs|ts))$/;

/** What the sandbox makes of an entry of ~/.codex. agent-sandbox.sh's codex_entry says the same, which a test checks. */
export function codexEntry(name: string): Entry {
    if (CODEX_OWN_DIRS.includes(name) || CODEX_OWN_FILES.includes(name)) return 'private';
    if (CODEX_DIRS.includes(name)) return 'dir';
    if (Object.hasOwn(CODEX_FILES, name)) return 'file';
    if (name === 'auth.json') return 'login';
    if (CODEX_COPIED.includes(name)) return 'copied';
    if (name === 'skills') return 'skills';
    if (CODEX_PRIVATE.test(name)) return 'private';
    return CODEX_CONFIG.test(name) ? 'config' : 'other';
}

const CODEX_NOTE =
    " Of ~/.codex, only Codex's own sessions, memories and logs persist, for later agents in this directory: the configuration, hooks and skills there are read-only, and changes to config.toml are gone at the next launch.";

const codex: Adapter = {
    grant(ctx) {
        const { policy, env, home, workspace, args } = ctx;
        const inside = join(home, '.codex');
        // At its own path: Codex knows by that which hooks the user trusts.
        const state = privateState(ctx, {
            who: 'Codex',
            given: env.CODEX_SANDBOX_HOME || env.CODEX_HOME || inside,
            setting: 'CODEX_SANDBOX_HOME',
            entry: codexEntry,
            dirs: CODEX_DIRS,
            files: CODEX_FILES,
        });
        for (const file of ['config.toml', 'auth.json'].map((name) => join(state, name))) {
            if (isLink(file))
                throw new Error(
                    `${file} is a symlink, which a sandboxed agent could have made. Use a regular file, or set CODEX_SANDBOX_HOME to separate state.`,
                );
        }
        if (inside !== state) policy.links.set(inside, state);
        const { alongside } = shareLogin(ctx, state, 'codex', 'auth.json');
        // Started in a worktree, or with -w from its checkout: the same sessions.
        const checkout = workspace.replace(/(?<=.)\/\.claude\/worktrees\/[^/]+$/, '');
        const own = takeCodexHome({
            top: join(env.XDG_STATE_HOME || join(home, '.local/state'), 'agent-sandbox/codex', workspaceKey(state), workspaceKey(checkout)),
            key: workspaceKey(env.SANDBOX_WORKTREE ? join(workspace, '.claude/worktrees', env.SANDBOX_WORKTREE) : workspace),
            state,
            args,
        });
        policy.writable(own.dir, "Codex's sessions");
        for (const name of [...CODEX_OWN_DIRS, ...CODEX_OWN_FILES]) policy.links.set(join(state, name), join(own.dir, name));
        policy.env.CODEX_HOME = state;
        policy.env.CODEX_SQLITE_HOME = own.dir;
        return { skills: [join(state, 'skills'), ...sharedSkills(home)], alongside, hold: own.lock, note: CODEX_NOTE };
    },
    args({ dirs, note, skip, args }) {
        if (CODEX_OTHER.includes(args[0])) return args;
        const saved = CODEX_INTERACTIVE.includes(args[0]);
        const own = [
            ...(skip ? ['--dangerously-bypass-approvals-and-sandbox'] : []),
            // It can't update itself in here, and would ask at every launch.
            '-c',
            'check_for_update_on_startup=false',
            // A JSON string is a TOML one too.
            ...(note ? ['-c', `developer_instructions=${JSON.stringify(note)}`] : []),
            // A saved session has its own, and Codex refuses to go on with one when given these.
            ...(saved ? [] : dirs.map((d) => `--add-dir=${d}`)),
        ];
        return saved ? [args[0], ...own, ...args.slice(1)] : [...own, ...args];
    },
};

/** The state directory of a harness of which the sandbox has its own (see above), or null. */
export function privateStateDir(harness: string, env: NodeJS.ProcessEnv, home: string): string | null {
    if (harness === 'claude') return env.CLAUDE_SANDBOX_HOME || env.CLAUDE_CONFIG_DIR || join(home, '.claude');
    if (harness === 'codex') return env.CODEX_SANDBOX_HOME || env.CODEX_HOME || join(home, '.codex');
    return null;
}

/** What of that directory stays read-only for the agent, whatever it was granted. */
export function protectedConfig(harness: string, state: string): string[] {
    const entry = harness === 'codex' ? codexEntry : claudeEntry;
    return isDir(state)
        ? readdirSync(state)
              .filter((name) => ['config', 'skills'].includes(entry(name)))
              .map((name) => join(state, name))
        : [];
}

// --- OpenCode and Crush ------------------------------------------------------

type XdgKind = 'CONFIG' | 'DATA' | 'STATE' | 'CACHE';

/** One of a harness's XDG dirs: the sandbox's own, else the user's. */
function xdgDir(ctx: Launch, name: string, kind: XdgKind): string;
function xdgDir(ctx: Launch, name: string, kind: XdgKind, options: { optional: boolean }): string | null;
function xdgDir({ policy, env, home }: Launch, name: string, kind: XdgKind, { optional = false } = {}): string | null {
    const [variable, fallback] = {
        CONFIG: ['XDG_CONFIG_HOME', '.config'],
        DATA: ['XDG_DATA_HOME', '.local/share'],
        STATE: ['XDG_STATE_HOME', '.local/state'],
        CACHE: ['XDG_CACHE_HOME', '.cache'],
    }[kind];
    const dir = env[`${name.toUpperCase()}_SANDBOX_${kind}`] || join(env[variable] || join(home, fallback), name);
    if (optional && !isDir(dir)) return null;
    return stateDir(policy, dir, join(home, fallback, name));
}

const opencode: Adapter = {
    grant(ctx) {
        const config = xdgDir(ctx, 'opencode', 'CONFIG');
        xdgDir(ctx, 'opencode', 'DATA');
        xdgDir(ctx, 'opencode', 'STATE', { optional: true });
        xdgDir(ctx, 'opencode', 'CACHE', { optional: true });
        return { skills: [join(config, 'skills'), ...sharedSkills(ctx.home), join(ctx.home, '.claude/skills')] };
    },
    args: ({ skip, args }) => [...(skip ? ['--auto'] : []), ...args],
};

const crush: Adapter = {
    grant(ctx) {
        const config = xdgDir(ctx, 'crush', 'CONFIG');
        xdgDir(ctx, 'crush', 'DATA');
        return { skills: [join(config, 'skills'), ...sharedSkills(ctx.home)] };
    },
    args: ({ skip, args }) => [...(skip ? ['--yolo'] : []), ...args],
};

export const HARNESSES: Record<HarnessName, Adapter> = { claude, codex, opencode, crush };
export const isHarness = (x: string): x is HarnessName => Object.hasOwn(HARNESSES, x);

/** The harness's program: its real path, and the directory its code is in. */
export function findHarness(name: string, onPath: (command: string) => string | null): { file: string; dir: string } {
    const command = onPath(name);
    if (!command) throw new Error(`${name} is not installed or not on PATH`);
    const file = realpathSync(command);
    // An npm package loads code from all over the node_modules it's in.
    const at = file.indexOf('/node_modules/');
    return { file, dir: at < 0 ? dirname(file) : join(file.slice(0, at), 'node_modules') };
}

/**
 * Skills may be links out of the mounted state. An agent can write some of the
 * dirs these are in, so a link's target is mounted only where a harness keeps
 * skills, where the user said they are, or where the sandbox reads anyway.
 */
export function grantSkills({ policy, home, env, warn }: Launch, roots: readonly string[]): void {
    const known = ['.claude', '.codex', '.agents', '.config/opencode', '.config/crush'].flatMap((d) => [
        join(home, d, 'skills'),
        join(realpathSync(home), d, 'skills'),
    ]);
    for (const d of (env.SKILL_DIRS ?? '').split(':').filter(Boolean)) {
        // It would vouch for a link to anything in there, ~/.ssh included.
        if (holdsHome(existsSync(d) ? realpathSync(d) : resolve(d))) throw new Error(`SKILL_DIRS entry is too broad: ${d}`);
        known.push(resolve(d));
    }
    const allowed = (path: string) => policy.hasHosts(path) || known.some((d) => path === d || path.startsWith(`${d}/`));
    const left: string[] = [];
    const grant = (link: string) => {
        let target: string;
        try {
            target = realpathSync(link);
        } catch {
            return true; // Dangling on the host too.
        }
        if (allowed(target)) return Boolean(policy.readable(target));
        left.push(`  ${dirname(target)}: ${basename(link)}`);
        return false;
    };
    // The root, each skill, and a linked file or dir right in one.
    const scan = (dir: string, depth: number) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            if (entry.isSymbolicLink() && !grant(path)) continue;
            if (depth > 1 && isDir(path)) scan(path, depth - 1);
        }
    };
    for (const root of new Set(roots)) {
        if (!isDir(root) || !grant(root)) continue;
        if (realpathSync(root) !== root) policy.links.set(root, realpathSync(root));
        scan(root, 2);
    }
    if (left.length) {
        warn(
            `WARNING: some links in the skills dirs lead outside them and SKILL_DIRS, so these aren't mounted. Add the dirs of those you made yourself to skill_dirs in Kronik's config, or to SKILL_DIRS:\n${left.join('\n')}`,
        );
    }
}
