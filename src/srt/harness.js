// What each harness needs of a sandbox: its state, what of that is protected,
// its skills, and its command line. An adapter is
//
//   grant({ policy, env, home, cache, workspace, dirs, warn }) -> { skills }
//   args({ dirs, note, skip, args }) -> argv after the program's name
//
// where `skills` lists its skill directories and `dirs` the directories the
// agent is pointed at.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { holdsHome, isDir, isLink } from '../paths.js';

const CLAUDE_JSON = fileURLToPath(new URL('../../sandbox/claude-json.mjs', import.meta.url));

const isThere = (p) => existsSync(p) || isLink(p);

/**
 * A state directory, writable, and at `inside` too when that is another path.
 * Unless the harness is told where it is (`named`), it must be found there.
 */
function stateDir(policy, dir, inside, { named = false } = {}) {
    mkdirSync(dir, { recursive: true });
    const path = policy.writable(dir, 'agent state');
    if (inside !== path) {
        policy.links.set(inside, path);
        if (!named) policy.needed.add(inside);
    }
    return path;
}

const sharedSkills = (home) => [join(home, '.agents/skills')];

/** Names what is kept for a workspace dir in the cache, as agent-sandbox.sh does. */
export const workspaceKey = (dir) => `${basename(dir)}-${createHash('sha256').update(dir).digest('hex').slice(0, 12)}`;

// --- Claude Code -------------------------------------------------------------

// What the user's next Claude, unsandboxed, would run or obey: an agent that
// could add a hook to settings.json would have a way out.
const CLAUDE_DIRS = ['hooks', 'skills', 'plugins', 'agents', 'commands', 'rules', 'output-styles', 'workflows'];
const CLAUDE_FILES = { 'settings.json': '{}\n', 'settings.local.json': '{}\n', 'daemon.json': '{}\n', 'CLAUDE.md': '' };
const CLAUDE_CODE = ['local', 'scripts', 'bin'];
// What Claude both writes and runs without asking.
const CLAUDE_PRIVATE = ['shell-snapshots', 'session-env', 'rm-guard', 'jobs', 'daemon', 'chrome'];
// What else it writes there, which can't be protected.
const CLAUDE_OWN = [...CLAUDE_PRIVATE, 'backups', 'cache', 'debug', 'downloads', 'file-history', 'ide', 'paste-cache', 'plans', 'projects', 'sessions', 'state', 'statsig', 'tasks', 'teams', 'telemetry', 'todos', 'uploads'];

const COMMAND = /"(?:command|[A-Za-z]+Helper|awsAuthRefresh|awsCredentialExport|gcpAuthRefresh)"\s*:\s*"(?:[^"\\]|\\.)*"|"args"\s*:\s*\[[^\]]*\]/g;
const PATH_IN_COMMAND = /(?:~|\$HOME|\$\{HOME\}|\$CLAUDE_CONFIG_DIR|\$\{CLAUDE_CONFIG_DIR\})?\/[^\]\s"'\\;|&()<>]*/g;

/**
 * What in the state dir its settings' commands (hooks, the status line, key
 * helpers) name, as the entry at its top: renaming a dir around a script would
 * be as good as writing it.
 */
function commandEntries({ home, warn }, state) {
    const inside = join(home, '.claude');
    const names = new Set();
    for (const file of ['settings.json', 'settings.local.json']) {
        for (const command of readFileSync(join(state, file), 'utf8').match(COMMAND) ?? []) {
            for (const word of command.match(PATH_IN_COMMAND) ?? []) {
                const path = resolve(word.replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, home).replace(/^(\$CLAUDE_CONFIG_DIR|\$\{CLAUDE_CONFIG_DIR\})(?=\/)/, inside));
                const dir = [inside, state].find((d) => path.startsWith(`${d}/`));
                if (dir) names.add(path.slice(dir.length + 1).split('/')[0]);
            }
        }
    }
    return [...names].filter((name) => {
        if (CLAUDE_OWN.includes(name)) {
            warn(`WARNING: Claude's settings run something in ${inside}/${name}, which Claude writes to, so a sandboxed agent can change it. Move it to ${inside}/hooks.`);
            return false;
        }
        if (!isThere(join(state, name))) warn(`WARNING: Claude's settings run something in ${inside}/${name}, which doesn't exist, so a sandboxed agent can make it.`);
        return true;
    });
}

function protectClaude(ctx, state) {
    for (const name of CLAUDE_DIRS) if (!isThere(join(state, name))) mkdirSync(join(state, name), { recursive: true }); // Another launch may just have.
    for (const [name, empty] of Object.entries(CLAUDE_FILES)) if (!isThere(join(state, name))) writeFileSync(join(state, name), empty);
    const refuseLink = (name) => {
        if (isLink(join(state, name))) throw new Error(`${join(state, name)} is a symlink and cannot be protected in shared Claude state. Use a regular file or directory, or set CLAUDE_SANDBOX_HOME to separate state.`);
    };
    // Before reading what the settings name.
    for (const name of Object.keys(CLAUDE_FILES)) refuseLink(name);
    const scripts = readdirSync(state).filter((name) => /\.(sh|bash|py|js|mjs|cjs|ts)$/.test(name));
    for (const name of new Set([...CLAUDE_DIRS, ...Object.keys(CLAUDE_FILES), ...CLAUDE_CODE, ...scripts, ...commandEntries(ctx, state)])) {
        refuseLink(name);
        const path = join(state, name);
        // A workspace in there (a skill being written, say) stays writable.
        if (existsSync(path) && ctx.policy.modeOf(path) !== 'ro') ctx.policy.readOnly(path);
    }
    // Claude takes a .config.json here, its file's old name, over .claude.json,
    // so an agent that made one would choose the host's MCP servers. It passes
    // over a directory, so a read-only one holds the name.
    const old = join(state, '.config.json');
    if (isLink(old) || (existsSync(old) && !isDir(old))) {
        throw new Error(`Claude uses ${old} instead of ~/.claude.json. If you didn't make it, an agent may have: check the MCP servers in it, and remove it.`);
    }
    mkdirSync(old, { recursive: true });
    ctx.policy.readOnly(old);
}

/**
 * The sandbox's own .claude.json, kept between launches and brought up to date
 * with the host's (see claude-json.mjs). Agents running at once in a workspace
 * dir would write over each other's, so each takes the first copy that is
 * free. flock(1) locks our descriptor, so the lock lasts until we exit, and it's
 * the one agent-sandbox.sh takes.
 */
function claudeJson({ policy, home, cache, workspace, dirs, warn }) {
    const dir = join(cache, 'claude-json');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const base = join(realpathSync(dir), workspaceKey(workspace));
    let copy = `${base}.json`;
    for (let n = 2; ; n++) {
        const fd = openSync(`${copy}.lock`, 'a', 0o600);
        const { status } = spawnSync('flock', ['-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
        if (status === 0) break;
        closeSync(fd);
        if (status !== 75) {
            warn(`note: ${copy}.lock can't be locked, so agents running at once in this workspace share Claude's .claude.json and may lose what it remembers there.`);
            break;
        }
        copy = `${base}-${n}.json`;
    }
    if (isLink(copy)) rmSync(copy);
    // A new one starts with what the first remembers, the folders trusted there
    // above all. claude-json.mjs starts over from one it caught half written.
    if (copy !== `${base}.json` && !existsSync(copy) && existsSync(`${base}.json`) && !isLink(`${base}.json`)) copyFileSync(`${base}.json`, copy);
    const { status } = spawnSync(process.execPath, [CLAUDE_JSON, join(home, '.claude.json'), copy, ...dirs], { cwd: home, stdio: ['ignore', 'ignore', 'inherit'] });
    if (status !== 0) throw new Error(`can't bring Claude's ${copy} up to date`);
    policy.links.set(join(home, '.claude.json'), policy.writable(copy, "Claude's .claude.json"));
}

const claude = {
    grant(ctx) {
        const { policy, env, home } = ctx;
        if (env.CLAUDE_CONFIG_DIR && !env.CLAUDE_SANDBOX_HOME) {
            throw new Error("CLAUDE_CONFIG_DIR is set, which the srt backend can't sandbox yet: Claude keeps its .claude.json in there. Unset it, or set the sandbox's backend to bwrap");
        }
        const state = stateDir(policy, env.CLAUDE_SANDBOX_HOME || join(home, '.claude'), join(home, '.claude'));
        for (const name of CLAUDE_PRIVATE) {
            const path = join(state, name);
            if (isLink(path)) throw new Error(`${path} is a symlink, which a sandboxed agent could have made or could replace, and Claude runs what is in it; put the directory itself there`);
            mkdirSync(path, { recursive: true });
            policy.private(path);
        }
        protectClaude(ctx, state);
        claudeJson(ctx);
        return { skills: [join(state, 'skills')] };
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
const CODEX_OTHER = ('exec e review apply a login logout mcp mcp-server proto debug cloud completion help agents plugin app-server remote-control ' +
    'update doctor sandbox queue archive unarchive delete migrate-rollouts migrate-nfs-db exec-server features').split(' ');

const codex = {
    grant({ policy, env, home }) {
        const state = stateDir(policy, env.CODEX_SANDBOX_HOME || env.CODEX_HOME || join(home, '.codex'), join(home, '.codex'), { named: true });
        policy.env.CODEX_HOME = state;
        return { skills: [join(state, 'skills'), ...sharedSkills(home)] };
    },
    args({ dirs, note, skip, args }) {
        if (CODEX_OTHER.includes(args[0])) return args;
        const own = [
            ...(skip ? ['--dangerously-bypass-approvals-and-sandbox'] : []),
            // A JSON string is a TOML one too.
            ...(note ? ['-c', `developer_instructions=${JSON.stringify(note)}`] : []),
            ...dirs.map((d) => `--add-dir=${d}`),
        ];
        return CODEX_INTERACTIVE.includes(args[0]) ? [args[0], ...own, ...args.slice(1)] : [...own, ...args];
    },
};

// --- OpenCode and Crush ------------------------------------------------------

/** One of a harness's XDG dirs: the sandbox's own, else the user's. */
function xdgDir({ policy, env, home }, name, kind, { optional = false } = {}) {
    const [variable, fallback] = { CONFIG: ['XDG_CONFIG_HOME', '.config'], DATA: ['XDG_DATA_HOME', '.local/share'], STATE: ['XDG_STATE_HOME', '.local/state'], CACHE: ['XDG_CACHE_HOME', '.cache'] }[kind];
    const dir = env[`${name.toUpperCase()}_SANDBOX_${kind}`] || join(env[variable] || join(home, fallback), name);
    if (optional && !isDir(dir)) return null;
    return stateDir(policy, dir, join(home, fallback, name));
}

const opencode = {
    grant(ctx) {
        const config = xdgDir(ctx, 'opencode', 'CONFIG');
        xdgDir(ctx, 'opencode', 'DATA');
        xdgDir(ctx, 'opencode', 'STATE', { optional: true });
        xdgDir(ctx, 'opencode', 'CACHE', { optional: true });
        return { skills: [join(config, 'skills'), ...sharedSkills(ctx.home), join(ctx.home, '.claude/skills')] };
    },
    args: ({ skip, args }) => [...(skip ? ['--auto'] : []), ...args],
};

const crush = {
    grant(ctx) {
        const config = xdgDir(ctx, 'crush', 'CONFIG');
        xdgDir(ctx, 'crush', 'DATA');
        return { skills: [join(config, 'skills'), ...sharedSkills(ctx.home)] };
    },
    args: ({ skip, args }) => [...(skip ? ['--yolo'] : []), ...args],
};

export const HARNESSES = { claude, codex, opencode, crush };

/** The harness's program: { file, dir }, its real path and the directory its code is in. */
export function findHarness(name, onPath) {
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
export function grantSkills({ policy, home, env, warn }, roots) {
    const known = ['.claude', '.codex', '.agents', '.config/opencode', '.config/crush'].flatMap((d) => [join(home, d, 'skills'), join(realpathSync(home), d, 'skills')]);
    for (const d of (env.SKILL_DIRS ?? '').split(':').filter(Boolean)) {
        // It would vouch for a link to anything in there, ~/.ssh included.
        if (holdsHome(existsSync(d) ? realpathSync(d) : resolve(d))) throw new Error(`SKILL_DIRS entry is too broad: ${d}`);
        known.push(resolve(d));
    }
    const allowed = (path) => policy.modeOf(path) || known.some((d) => path === d || path.startsWith(`${d}/`));
    const left = [];
    const grant = (link) => {
        let target;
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
    const scan = (dir, depth) => {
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
        warn(`WARNING: some links in the skills dirs lead outside them and SKILL_DIRS, so these aren't mounted. Add the dirs of those you made yourself to skill_dirs in Kronik's config, or to SKILL_DIRS:\n${left.join('\n')}`);
    }
}
