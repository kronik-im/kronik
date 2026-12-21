// `kronik handoff <ref>`: start an agent in a tab of its own in this
// workspace and give it a task: a free tab (see findEmptyTab), or else a new
// one, so there is no claim protocol in the room.
//
// The new agent's first prompt is written here, from a reference to a ticket,
// PR or GitHub issue and an optional one-line note. It reaches the agent as if
// the user had typed it, so no other text from the asking agent crosses over.

import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, isAbsolute, normalize } from 'node:path';
import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { run } from './exec.js';
import { KRONIK_BIN, loadConfig, workspaceConfig, notSetUp, sandboxSettings, socketPath } from './config.js';
import { splitDirs, under } from './paths.js';
import { agentForTab, agentForAccount, isVacated, noteStarted } from './agents.js';
import { NoAccountError, assignAccount, pickAccount, reserveAccount } from './accounts.js';
import { beginRun, endRuns, recordDelegate } from './runs.js';
import { accountNumber, composeLabel, nickFor, MAX_LABEL_TEXT } from './naming.js';
import { breakoutRoom, openBreakout } from './breakout.js';

export class UsageError extends Error {}

const HARNESSES = ['claude', 'codex', 'opencode'];

/** Quote an argument for a POSIX shell. */
export const shq = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

/** How a prompt asks a harness to use a skill. */
function skillRef(harness, name) {
    if (harness === 'claude') return `/${name}`;
    if (harness === 'codex') return `$${name}`;
    return `the ${name} skill`;
}

function skillInstalled(harness, name, cwd) {
    const h = homedir();
    const roots = {
        claude: [join(process.env.CLAUDE_CONFIG_DIR || join(h, '.claude'), 'skills'), join(cwd, '.claude/skills')],
        codex: [join(process.env.CODEX_HOME || join(h, '.codex'), 'skills'), join(h, '.agents/skills'), join(cwd, '.agents/skills')],
        opencode: [
            join(process.env.XDG_CONFIG_HOME || join(h, '.config'), 'opencode/skills'),
            join(h, '.claude/skills'),
            join(h, '.agents/skills'),
            join(cwd, '.opencode/skills'),
            join(cwd, '.claude/skills'),
        ],
    }[harness];
    return roots.some((r) => existsSync(join(r, name, 'SKILL.md')));
}

/**
 * What a task reference names: `what` is how the prompt says it, `where` the
 * agent can read it, `title` how the tab says it, and `pr` a PR's number.
 * Throws a UsageError if it is malformed. The patterns are strict: a sandboxed
 * agent may have sent the reference, and it ends up in a command typed into a
 * host shell.
 */
function parseRef(ref) {
    const where = 'in the tracker or on GitHub';
    if (/^[A-Z][A-Z0-9]*-\d+$/.test(ref)) return { what: ref, where, title: ref };
    const pr = /^PR (\d+)$/.exec(ref)?.[1];
    if (pr) return { what: ref, where, title: ref, pr };
    // "#17", or "owner/repo#17" for an issue of another repo than the one the
    // agent starts in. That is often too long for a title, so it gets "#17".
    const issue = /^(?:([A-Za-z0-9][\w-]{0,38}\/(?!\.{1,2}#)[\w.-]{1,100}))?(#[1-9]\d{0,9})$/.exec(ref);
    if (!issue) {
        throw new UsageError(`"${ref}" is not a ticket key (PROJ-180), a PR (PR 415) or a GitHub issue (#17 or owner/repo#17)`);
    }
    const [, repo, number] = issue;
    return { what: `GitHub issue ${number}${repo ? ` in ${repo}` : ''}`, where: 'on GitHub', title: number };
}

export function validate(opts) {
    const { ref, note = '', run: skill, auto, harness = 'claude', model, repo } = opts;
    if (!ref && !note) throw new UsageError('give a ticket key, a PR or a GitHub issue (quote "#17"), or --note');
    const task = ref ? parseRef(ref) : null;
    if (!HARNESSES.includes(harness)) throw new UsageError('--harness must be claude, codex or opencode');
    if (model && !/^[A-Za-z0-9][A-Za-z0-9._:/@-]*(\[[0-9a-z]+\])?$/.test(model)) {
        throw new UsageError(`"${model}" is not a model name`);
    }
    if (note.length > 120) throw new UsageError('the note must be one line of 120 characters or fewer');
    // The note is typed into a shell: a control character there, such as ^C,
    // could make it run the rest of the line.
    if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(note)) {
        throw new UsageError('the note must be one line, with no control characters');
    }
    if (skill !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(skill)) {
        throw new UsageError(`"${skill}" is not a skill name`);
    }
    // It's typed into a shell when a tab is reused, like the note.
    if (repo !== undefined && (!isAbsolute(repo) || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(repo))) {
        throw new UsageError('--repo must be an absolute path, with no control characters');
    }
    if (auto && !skill) throw new UsageError('--auto needs --run');
    if (skill && !task?.pr) throw new UsageError('--run needs a "PR <n>" reference');
}

/** The new agent's first prompt. */
export function buildPrompt({ ref, note = '', run: skill, auto, harness = 'claude', sender, worktree = true, breakout }) {
    let hints = worktree
        ? ' Your worktree may be left from an earlier task, so start any new branch' +
          ' from an up to date default branch, not from the branch it is on.'
        : '';
    if (breakout) {
        hints +=
            ` Talk with ${sender} in the breakout room ${breakout}, which Kronik has put you both in,` +
            ' and keep the workspace room for your status posts.';
    }
    let p;
    if (ref) {
        const { what, where, pr } = parseRef(ref);
        p = `You were started in this tab by ${sender}, using kronik handoff, to take ${what}.`;
        if (skill) {
            p += ' Announce it and rename your tab as the coordination skill describes,';
            p +=
                harness === 'opencode'
                    ? ` then load ${skillRef(harness, skill)} and follow it for PR ${pr}${auto ? ' with --auto' : ''}.`
                    : ` then run ${skillRef(harness, skill)} ${pr}${auto ? ' --auto' : ''}.`;
        } else {
            p += ` Read it ${where}, then announce it, rename your tab and start,`;
            p += ' as the coordination skill describes.';
        }
        p += hints;
        if (note) p += ` Note from ${sender}: ${note}`;
    } else {
        p = `You were started in this tab by ${sender}, using kronik handoff, to work on: ${note.replace(/\.$/, '')}.`;
        p += ' Announce it, rename your tab and start, as the coordination skill describes.';
        p += hints;
    }
    // Claude gets the coordination skill from its SessionStart hook; the
    // others load it themselves, before anything the prompt asks for.
    if (harness !== 'claude') {
        const how = harness === 'opencode' ? ' with your skill tool' : '';
        p = `First load ${skillRef(harness, 'coordination')}${how} and follow it for this session. ${p}`;
    }
    return p;
}

/** The argv that starts the agent. */
export function agentCommand({ harness = 'claude', model, prompt, worktreeName, worktreeDir, launcher }) {
    const opts = [];
    if (worktreeName) {
        if (harness === 'claude') opts.push('--worktree', worktreeName);
        else if (harness === 'codex') opts.push('--cd', worktreeDir);
        else opts.push(worktreeDir);
    }
    if (model) opts.push('--model', model);
    // Claude and Codex take the prompt after "--", so that a variadic option
    // can't swallow it. OpenCode's argument is the project dir.
    const promptArgs = harness === 'opencode' ? ['--prompt', prompt] : ['--', prompt];
    return launcher ? [...launcher, harness, '--', ...opts, ...promptArgs] : [harness, ...opts, ...promptArgs];
}

/** Does dir look like a repo's main checkout (a .git directory), without running git? */
function isMainCheckout(dir) {
    try {
        return lstatSync(join(dir, '.git')).isDirectory();
    } catch {
        return false;
    }
}

/**
 * The main checkout of the repo cwd is in: the top of its work tree, or for a
 * linked worktree, the checkout it was made from. A submodule, or a repo with
 * its git dir elsewhere, is its own main checkout.
 */
function mainCheckout(cwd) {
    const [top, gitDir, common] = run('git', [
        '-C', cwd, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir',
    ]).trim().split('\n');
    return gitDir === common ? top : dirname(common);
}

/** The real path of dir, or dir itself if it can't be read. */
function real(dir) {
    try {
        return realpathSync(dir);
    } catch {
        return dir;
    }
}

/**
 * The directory to start in, for `--repo`. An untrusted asker may name only
 * the main checkout of a repo that is inside one of `writable`, the
 * directories the workspace's sandbox lets every agent write, or that some
 * pane's shell in the workspace is in, as Herdr reports it, so it can't start
 * an agent anywhere else on the host. Not one of `writable` itself: the
 * sandbox infers a read-only project root from the repo's parent, which is
 * then outside what the asker was given. Nor one in `readOnly`, directories
 * the user made read-only, if that is the nearer of the two: the sandbox
 * would mount the new agent's checkout writable over it.
 */
export function repoDir(repo, { worktree, untrusted, panes, writable = [], readOnly = [] }) {
    const dir = real(normalize(repo)).replace(/(.)\/+$/, '$1');
    if (untrusted) {
        // The nearest of `dirs` that holds dir, as the length of its path.
        const nearest = (dirs) => Math.max(0, ...dirs.filter(isAbsolute).map(real).filter((d) => under(dir, [d])).map((d) => d.length));
        const rw = nearest(writable);
        const inside = rw > 0 && rw < dir.length && nearest(readOnly) <= rw;
        // Not real(p.cwd): an agent could have put a link in that place.
        if (!inside && !panes.some((p) => p.cwd === dir)) {
            throw new UsageError(
                `through Kronik's relay, --repo must be a repo inside one of the workspace's sandbox rw_dirs (and not in a directory it has read-only there), or one a pane in this workspace is in, and ${dir} is neither`,
            );
        }
        // A pane may be at a prompt in $HOME, or in /: neither is a project.
        if (!isMainCheckout(dir) || dir === real(homedir()) || dir === '/') {
            throw new UsageError(`through Kronik's relay, --repo must be a repo's main checkout, and ${dir} isn't`);
        }
        return dir;
    }
    if (!worktree) {
        let st;
        try {
            st = statSync(dir);
        } catch (e) {
            throw new UsageError(`--repo ${dir}: ${e.code === 'ENOENT' ? 'no such directory' : e.message}`);
        }
        if (!st.isDirectory()) throw new UsageError(`--repo ${dir} is not a directory`);
        return dir;
    }
    try {
        return mainCheckout(dir);
    } catch (e) {
        throw new UsageError(`--repo ${dir} isn't in a git checkout (${e.message})`);
    }
}

/** Whether a workspace's agents start with `kronik sandbox`, not a launcher of the user's. */
const usesBundledSandbox = (ws) => ws.launcher?.[0] === KRONIK_BIN && ws.launcher[1] === 'sandbox';

/** The directories a workspace's sandbox settings make read-only. */
const readOnlyDirs = ({ ref_dirs, project_root, env }) =>
    [project_root, env.PROJECT_ROOT, ...ref_dirs, ...splitDirs(env.REF_DIRS), ...(env.RO_BINDS ?? '').split(':')].filter(Boolean);

/** Make Claude's worktree layout for a harness that doesn't: .claude/worktrees/<name>. */
function makeWorktree(repo, name) {
    const dir = join(repo, '.claude/worktrees', name);
    if (existsSync(join(dir, '.git'))) return dir;
    const branch = `worktree-${name}`;
    let hasBranch = true;
    try {
        run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    } catch {
        hasBranch = false;
    }
    if (hasBranch) {
        run('git', ['-C', repo, 'worktree', 'add', '--quiet', dir, branch]);
    } else {
        let base = 'HEAD';
        try {
            base = run('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', 'origin/HEAD']).trim();
        } catch {
            // No remote default branch.
        }
        run('git', ['-C', repo, 'worktree', 'add', '--quiet', '-b', branch, dir, base]);
    }
    return dir;
}

/**
 * The first tab a handoff may use again: { tab, pane }, or null. An agent that
 * Kronik started there exited, its title is still as that agent left it
 * (`vacated`), and it has no agent, and an unfocused pane at a bare shell
 * prompt that shows the agent gone, not suspended.
 */
export function findEmptyTab(tabs, panes, vacated = isVacated, idle = (id) => herdr.shellIdle(id, { stopped: 'strict' })) {
    for (const tab of tabs) {
        const own = panes.filter((p) => p.tab_id === tab.tab_id);
        if (own.some((p) => p.agent) || !vacated(tab)) continue;
        for (const p of own.filter((p) => !p.focused)) {
            try {
                if (idle(p.pane_id)) return { tab, pane: p.pane_id };
            } catch {
                // The pane went away.
            }
        }
    }
    return null;
}

/** The exit code for an error from {@link handoff}. */
export const exitCodeFor = (e) => (e instanceof UsageError ? 2 : e instanceof NoAccountError ? 3 : 1);

/**
 * Where a handoff is asked from, when it's this process's own tab: its
 * workspace, the asking agent (or null) and the checkout to start from.
 */
function fromHere() {
    if (!herdr.inHerdr() || !process.env.HERDR_WORKSPACE_ID) throw new Error('not in a Herdr workspace');
    const config = loadConfig();
    const workspace = herdr.getWorkspace(process.env.HERDR_WORKSPACE_ID);
    const ws = workspaceConfig(config, workspace);
    if (!ws) throw new Error(notSetUp(config, workspace));
    const accounts = converse.visibleAccounts();
    if (!accounts.length) {
        throw new Error(
            "no converse accounts can be read here: none are set up yet, or this agent has only its daemon's socket",
        );
    }
    const asker = process.env.HERDR_TAB_ID ? agentForTab(process.env.HERDR_TAB_ID, { config, accounts }) : null;
    return { config, workspace, ws, accounts, asker, cwd: process.cwd() };
}

/**
 * Where a handoff is asked from, when the relay asks for the agent on an
 * account's socket: that agent's tab, and the directory of its pane's shell
 * as Herdr reports it (`cwd`, not the agent's own `foreground_cwd`), which the
 * agent can't change. The new agent always runs under the workspace's
 * launcher. The asker may be sandboxed and able to write to that
 * checkout, its git config and hooks included, so `untrusted` says to run no
 * git there on the host.
 */
export function fromAgent(account) {
    const config = loadConfig();
    const accounts = converse.listAccounts();
    const asker = agentForAccount(account, { config, accounts });
    if (!asker) throw new Error(`no agent is running in the tab for ${account}`);
    // The asker may be sandboxed: what it starts must be too.
    if (!asker.ws.launcher) {
        throw new Error(`workspace "${asker.ws.label}" has no sandbox or launcher in Kronik's config, so the relay won't start an agent, which would run unsandboxed`);
    }
    const cwd = asker.pane.cwd;
    if (!cwd) throw new Error(`Herdr doesn't say which directory pane ${asker.pane.pane_id} is in`);
    // It's typed into a host shell when a tab is reused, like the note.
    if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(cwd)) {
        throw new UsageError(`the pane's directory has control characters in its name, so Kronik won't start an agent there`);
    }
    // Another agent that can write around it may have put the link there.
    if (real(cwd) !== cwd) {
        throw new UsageError(`the pane's directory, ${cwd}, is reached through a link to ${real(cwd)}, so Kronik won't start an agent there; cd to its real path in the pane first`);
    }
    return { config, workspace: asker.workspace, ws: asker.ws, accounts, asker, cwd, untrusted: true };
}

/**
 * True once Herdr sees the agent, false when the shell is back at its prompt.
 * For the bundled sandbox, return null on timeout unless Herdr has identified
 * the requested harness. A custom launcher may hide the agent from Herdr,
 * so without an expected harness a pane still busy at the deadline counts.
 */
export async function agentStarted(paneId, { harness, min = 2500, max = 30_000, every = 500 } = {}) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const end = performance.now() + max;
    // The shell needs a moment to start the command at all.
    for (await sleep(Math.min(min, max)); ; await sleep(Math.min(every, end - performance.now()))) {
        if (herdr.shellIdle(paneId)) return false;
        const agent = herdr.getPane(paneId).agent;
        if (agent && (!harness || agent === harness)) return true;
        if (performance.now() >= end) return harness ? null : true;
    }
}

/**
 * Start an agent for a task. `from` says where the handoff is asked from
 * ({ config, workspace, ws, accounts, asker, cwd, untrusted }), or is a function that
 * returns it; by default it's this process's own tab. Returns what it did:
 * { tab, tabId, pane, nick, output }.
 */
export async function handoff(opts, from = fromHere) {
    validate(opts);
    return start(opts, typeof from === 'function' ? from() : from);
}

async function start(opts, { config, workspace, ws, accounts, asker, cwd, untrusted }) {
    const since = Date.now();
    const { worktree = true, dryRun } = opts;
    const tabs = herdr.listTabs(workspace.workspace_id);
    const panes = herdr.listPanes(workspace.workspace_id);
    // With --repo, the agent starts there instead of where the asker is.
    if (opts.repo) {
        // A launcher of the user's may not give its agents the block's rw_dirs.
        const sb = untrusted && usesBundledSandbox(ws) ? sandboxSettings(config, ws.label) : null;
        cwd = repoDir(opts.repo, { worktree, untrusted, panes, writable: sb?.rw_dirs, readOnly: sb ? readOnlyDirs(sb) : [] });
    }
    const reuse = findEmptyTab(tabs, panes);
    const claim = claimAccount(reuse?.tab.tab_id ?? null, { ws, accounts, dryRun });
    try {
        return await startAs(claim, opts, { workspace, ws, accounts, asker, cwd, untrusted, reuse, since });
    } catch (e) {
        claim.release();
        throw e;
    }
}

/**
 * The new agent's account: { account, give, release }, where `give(tabId)`
 * makes it a new tab's, and `release()` frees it if that never came. A dry
 * run takes none.
 */
function claimAccount(tabId, { ws, accounts, dryRun }) {
    if (!dryRun && !tabId) {
        const r = reserveAccount({ ws, accounts });
        let given = false;
        return {
            account: r.account,
            give: (id) => {
                r.give(id);
                given = true;
            },
            release: () => given || r.release(),
        };
    }
    const account = dryRun ? pickAccount(tabId, { ws, accounts }).account : assignAccount(tabId, { ws, accounts });
    return { account, give: () => {}, release: () => {} };
}

async function startAs({ account, give }, opts, { workspace, ws, accounts, asker, cwd, untrusted, reuse, since }) {
    const { harness = 'claude', worktree = true, dryRun } = opts;
    const sender = asker?.nick ?? 'another agent';
    const cfg = converse.accountConfig(account, accounts);
    const nick = nickFor(accountNumber(ws.account_prefix, account), cfg.nick);
    if (opts.breakout && !(asker && cfg.room)) {
        throw new UsageError(
            asker ? `--breakout needs a workspace room in ${account}'s converse config` : '--breakout needs an agent to hand off from',
        );
    }
    const breakout = opts.breakout ? breakoutRoom(cfg.room, asker.nick, nick) : null;
    const env = {
        CONVERSE_ACCOUNT: account,
        ...(cfg.room && { CONVERSE_ROOM: cfg.room }),
        ...(cfg.owner && { CONVERSE_OWNER: cfg.owner }),
        // Only a launcher can keep Kronik's state from the agent, so only
        // its agents ask the relay; the others hand off themselves.
        ...(ws.launcher && { KRONIK_SOCKET: socketPath(account) }),
        // An agent may be able to put a link in the directory's place after
        // it was checked: `kronik sandbox` refuses to start anywhere else.
        ...(untrusted && usesBundledSandbox(ws) && { KRONIK_START_DIR: cwd }),
    };

    if (opts.run && !skillInstalled(harness, opts.run, cwd)) {
        throw new UsageError(`no skill named "${opts.run}" installed for ${harness}`);
    }
    // For an asker that may be sandboxed, the checkout is its pane's directory
    // as it is: git there could run hooks or filters the asker wrote.
    if (untrusted && worktree && harness !== 'claude') {
        throw new UsageError(`through Kronik's relay, a handoff to ${harness} needs --no-worktree`);
    }
    if (untrusted && worktree && !isMainCheckout(cwd)) {
        throw new UsageError(
            `through Kronik's relay, a worktree is made from the pane's directory, and ${cwd} isn't a repo's main checkout; use --no-worktree`,
        );
    }
    const repo = worktree && !untrusted ? mainCheckout(cwd) : cwd;
    const prompt = buildPrompt({ ...opts, harness, sender, worktree, breakout });
    const worktreeName = worktree ? nick : null;
    const worktreeDir = worktree && harness !== 'claude' ? join(repo, '.claude/worktrees', worktreeName) : null;
    const argv = agentCommand({ ...opts, harness, prompt, worktreeName, worktreeDir, launcher: ws.launcher });
    const title = opts.ref && parseRef(opts.ref).title;
    const label = title && title.length <= MAX_LABEL_TEXT ? composeLabel(nick, title) : nick;
    // On the command, not in a new tab's env: the tab's shell outlives the
    // agent, and the account may be another tab's by then.
    const commandLine = ['env', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...argv].map(shq).join(' ');

    if (dryRun) {
        const where = reuse ? `use tab "${reuse.tab.label}" (${reuse.tab.tab_id}), pane ${reuse.pane}` : `open tab "${label}"`;
        return {
            tab: reuse?.tab.label ?? label,
            tabId: reuse?.tab.tab_id ?? null,
            pane: reuse?.pane ?? null,
            nick,
            output:
                `Would ${where} in ${repo} as ${account} (${nick})` +
                `${breakout ? `, open the breakout room ${breakout}` : ''} and run:\n  ${commandLine}`,
        };
    }
    if (breakout) {
        const jid = accounts.find((a) => a.name === account)?.jid;
        if (!jid) throw new Error(`the converse accounts don't say what ${account}'s JID is, so it can't join a breakout room`);
        let opened;
        try {
            opened = await openBreakout({ room: cfg.room, asker, agent: { account, nick, jid }, owner: cfg.owner, about: opts.ref });
        } catch (e) {
            throw new Error(`couldn't open the breakout room ${breakout}: ${e.message}`);
        }
        if (opened.inviteError) console.error(`kronik: the user wasn't invited to ${breakout}: ${opened.inviteError}`);
    }
    if (worktreeDir) makeWorktree(repo, worktreeName);
    let tab, pane;
    // Before the agent is launched, so that Herdr detecting it doesn't start
    // a later run, which would leave out what is sent to it until then.
    const launch = (command) => {
        try {
            beginRun(account, { pane: pane.pane_id, tab: tab.tab_id, since });
        } catch (e) {
            console.error(`kronik: couldn't note when the agent started: ${e.message}`);
        }
        try {
            herdr.runInPane(pane.pane_id, command);
        } catch (e) {
            endRuns((run) => run.pane !== pane.pane_id); // Nothing was launched.
            throw e;
        }
    };
    if (reuse) {
        tab = reuse.tab;
        pane = { pane_id: reuse.pane };
        // Another handoff may have taken the tab since it was picked.
        if (!herdr.shellIdle(pane.pane_id) || herdr.getPane(pane.pane_id).agent) {
            throw new Error(`tab "${tab.label}" was taken while this handoff started; try again`);
        }
        // The user may have left a command half typed, which the shell's
        // state doesn't show: Ctrl-C drops it, in any line editing mode. The
        // terminal flushes its input when it handles ^C, so wait for that
        // before typing.
        herdr.sendKeys(pane.pane_id, 'ctrl+c');
        await new Promise((r) => setTimeout(r, 300));
        // Its shell may be anywhere; Claude's --worktree needs the repo.
        launch(`cd ${shq(repo)} && ${commandLine}`);
    } else {
        ({ tab, root_pane: pane } = herdr.createTab({ workspaceId: workspace.workspace_id, cwd: repo, label }));
        give(tab.tab_id);
        launch(commandLine);
    }
    const started = await agentStarted(pane.pane_id, { harness: usesBundledSandbox(ws) ? harness : undefined });
    if (!started) {
        // Exited: an agent the user runs there later starts its own run.
        if (started === false) endRuns((run) => run.pane !== pane.pane_id);
        const reason = started === null ? `Herdr did not detect ${harness} before the timeout` : `${harness} exited during startup`;
        throw new Error(`${reason} in tab "${label}". Its pane shows:\n${herdr.readPane(pane.pane_id)}`);
    }
    // The agent has started: nothing after this may fail the handoff, or a
    // retry would start a second one.
    try {
        // A tab an agent exited from still shows that agent's task.
        if (tab.label !== label) tab = herdr.renameTab(tab.tab_id, label) ?? { ...tab, label };
    } catch (e) {
        console.error(`kronik: the handoff worked, but the tab couldn't be renamed: ${e.message}`);
    }
    try {
        recordDelegate(asker?.account, account);
        noteStarted(tab.tab_id);
    } catch (e) {
        console.error(`kronik: the handoff worked, but Kronik couldn't note it: ${e.message}`);
    }
    return {
        tab: tab.label ?? label,
        tabId: tab.tab_id,
        pane: pane.pane_id,
        nick,
        output:
            `Started ${harness} in tab "${label}" (${tab.tab_id}), pane ${pane.pane_id}, as ${nick}` +
            (breakout ? `. Talk with it in the breakout room ${breakout}` : ''),
    };
}
