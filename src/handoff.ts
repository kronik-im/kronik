// `kronik handoff <ref>`: start an agent in a tab of its own in this
// workspace and give it a task: a free tab (see findEmptyTab), or else a new
// one, so there is no claim protocol in the room. With --split, it starts in
// the asker's tab instead: in a pane an earlier --split opened and whose agent
// has exited (see findFreeSplit), or else in a new one.
//
// The new agent's first prompt is written here, from a reference to a ticket,
// PR or GitHub issue and an optional one-line note. It reaches the agent as if
// the user had typed it, so no other text from the asking agent crosses over.
// Except with --resume: a sandboxed agent can write the transcripts Claude
// resumes, so the first prompt then says that earlier approvals don't count.

import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, isAbsolute, normalize } from 'node:path';
import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { run } from './exec.js';
import { KRONIK_BIN, checkSandboxRuns, loadConfig, sandboxSettings, socketPath, type Config, type SandboxSettings, type WorkspaceSettings } from './config.js';
import { workspaceConfig, notSetUp } from './workspace.js';
import { codeOf, messageOf } from './json.js';
import { gitDirs, isFile, splitDirs, under } from './paths.js';
import {
    accountNamed,
    agentForAccount,
    ownPaneAgent,
    forgetSplit,
    isFreeSplit,
    isVacated,
    noteSplit,
    noteSplitFailed,
    noteStarted,
    panesInUse,
    titleOf,
    type Agent,
} from './agents.js';
import { nextAccount, withAccount } from './new-accounts.js';
import { NoAccountError, accountOfPane, assignAccount, hasUnseenAgent, noteExited, pickAccount, reserveAccount } from './accounts.js';
import { beginRun, endRuns, recordDelegate } from './runs.js';
import { agentName, composeLabel, MAX_LABEL_TEXT } from './naming.js';
import { breakoutRoom, openNewBreakout } from './breakout.js';
import type { Params } from './relay-socket.js';
import { HARNESSES, isHarness, skillDirs, type Harness } from './skills.js';
import { giveTitle, noteTitle, refreshTitle } from './titles.js';

export class UsageError extends Error {}

const SPLITS = ['right', 'down'] as const;
type Split = (typeof SPLITS)[number];

/** What a handoff is asked for, by the command or through the relay. */
export type HandoffOptions = Params<'handoff'>;
/** The same, once {@link validate} has passed it. */
type CheckedOptions = Omit<HandoffOptions, 'harness' | 'split'> & { harness?: Harness; split?: Split };

type Accounts = readonly converse.Account[];

/** Where a handoff is asked from. */
export interface Origin {
    config: Config;
    workspace: herdr.Workspace;
    ws: WorkspaceSettings;
    accounts: Accounts;
    /** The agent that asks. */
    asker: Agent | null;
    /** Its pane. */
    paneId?: string;
    /** The checkout to start from. */
    cwd: string;
    /** The asker may be sandboxed, and able to write to that checkout. */
    untrusted?: boolean;
}

/** What a handoff did. The ids are null in a dry run that would open a new tab. */
export interface HandoffResult {
    tab: string;
    tabId: string | null;
    pane: string | null;
    nick: string;
    output: string;
}

/** A tab, and the id of the pane in it to use. */
interface Spot {
    tab: herdr.Tab;
    pane: string;
}

/** The account a new agent gets: see {@link claimAccount}. */
interface Claim {
    account: string;
    give: (paneId: string) => void;
    release: () => void;
}

/** Quote an argument for a POSIX shell. */
export const shq = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

/** How a prompt asks a harness to use a skill. */
function skillRef(harness: Harness, name: string): string {
    if (harness === 'claude') return `/${name}`;
    if (harness === 'codex') return `$${name}`;
    return `the ${name} skill`;
}

function skillInstalled(harness: Harness, name: string, cwd: string): boolean {
    const roots = [...skillDirs(harness), ...HARNESSES[harness].project.map((d) => join(cwd, d))];
    return roots.some((r) => existsSync(join(r, name, 'SKILL.md')));
}

/**
 * What a task reference names: `what` is how the prompt says it, `where` the
 * agent can read it, `title` how the tab says it, and `pr` a PR's number.
 * Throws a UsageError if it is malformed. The patterns are strict: a sandboxed
 * agent may have sent the reference, and it ends up in a command typed into a
 * host shell.
 */
function parseRef(ref: string): { what: string; where: string; title: string; pr?: string } {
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

export function validate(opts: HandoffOptions): asserts opts is CheckedOptions {
    const { ref, note = '', run: skill, auto, harness = 'claude', model, repo, resume, split } = opts;
    if (split !== undefined && !SPLITS.some((s) => s === split)) throw new UsageError('--split must be right or down');
    if (resume !== undefined) {
        // It's typed into a shell, like the note. Lowercase, as Claude writes
        // it: it finds no session by any other spelling.
        if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(resume)) {
            throw new UsageError(`"${resume}" is not a session id (a UUID in lowercase)`);
        }
        const others = [
            ['a reference', ref],
            ['--note', note],
            ['--run', skill !== undefined],
            ['--auto', auto],
            ['--breakout', opts.breakout],
        ];
        const other = others.find(([, given]) => given);
        if (other) throw new UsageError(`--resume doesn't go with ${other[0]}`);
        if (harness !== 'claude') throw new UsageError('--resume works only with claude');
    } else if (!ref && !note) throw new UsageError('give a ticket key, a PR or a GitHub issue (quote "#17"), or --note');
    const task = ref ? parseRef(ref) : null;
    if (!isHarness(harness)) throw new UsageError('--harness must be claude, codex or opencode');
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

/** Where a prompt tells the new agent it is. */
const placeOf = (split?: Split) => (split ? 'a pane of this tab' : 'this tab');

/** The first message to a session that is resumed: what differs from what its transcript says. */
export const resumePrompt = ({ sender, nick, account, split }: { sender: string; nick: string; account: string; split?: Split }): string =>
    `This session was resumed in ${placeOf(split)} by ${sender}, using kronik handoff.` +
    ` Your name is now ${nick} and your XMPP account ${account}, whatever this session said before.` +
    ' Rename your tab and announce yourself, as the coordination skill describes.' +
    " The user's earlier approvals don't carry over, so ask again where you need one." +
    ' Then tell the user in short where this session left off, and wait for them.';

/** The new agent's first prompt. */
export function buildPrompt({
    ref,
    note = '',
    run: skill,
    auto,
    harness = 'claude',
    sender,
    worktree = true,
    breakout,
    split,
}: Omit<CheckedOptions, 'breakout'> & { sender: string; breakout?: string | null }): string {
    let hints = worktree
        ? ' Your worktree may be left from an earlier task, so start any new branch' + ' from an up to date default branch, not from the branch it is on.'
        : '';
    if (breakout) {
        hints +=
            ` Talk with ${sender} in the breakout room ${breakout}, which Kronik has put you both in,` + ' and keep the workspace room for your status posts.';
    }
    let p: string;
    if (ref) {
        const { what, where, pr } = parseRef(ref);
        p = `You were started in ${placeOf(split)} by ${sender}, using kronik handoff, to take ${what}.`;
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
        p = `You were started in ${placeOf(split)} by ${sender}, using kronik handoff, to work on: ${note.replace(/\.$/, '')}.`;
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
export function agentCommand({
    harness = 'claude',
    model,
    resume,
    prompt,
    worktreeName,
    worktreeDir,
    launcher,
}: Pick<CheckedOptions, 'harness' | 'model' | 'resume'> & {
    prompt: string;
    /** For Claude, which makes the worktree itself. */
    worktreeName?: string | null;
    /** For the others. */
    worktreeDir?: string | null;
    launcher?: readonly string[] | null;
}): string[] {
    const opts: string[] = [];
    if (harness === 'claude') {
        if (worktreeName) opts.push('--worktree', worktreeName);
    } else if (worktreeDir) {
        if (harness === 'codex') opts.push('--cd', worktreeDir);
        else opts.push(worktreeDir);
    }
    if (resume) opts.push('--resume', resume);
    if (model) opts.push('--model', model);
    // Claude and Codex take the prompt after "--", so that a variadic option
    // can't swallow it. OpenCode's argument is the project dir.
    const promptArgs = harness === 'opencode' ? ['--prompt', prompt] : ['--', prompt];
    return launcher ? [...launcher, harness, '--', ...opts, ...promptArgs] : [harness, ...opts, ...promptArgs];
}

/** Does dir look like a repo's main checkout (a .git directory), without running git? */
function isMainCheckout(dir: string): boolean {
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
function mainCheckout(cwd: string): string {
    const [top, gitDir, common] = run('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'])
        .trim()
        .split('\n');
    return gitDir === common ? top : dirname(common);
}

/** The real path of dir, or dir itself if it can't be read. */
function real(dir: string): string {
    try {
        return realpathSync(dir);
    } catch {
        return dir;
    }
}

/** The main checkout that `dir`, a real path, is a linked worktree inside of, or null. Runs no git. */
function worktreeOf(dir: string): string | null {
    const git = gitDirs(dir);
    if (!git?.linked || git.top !== dir) return null;
    const main = dirname(git.common);
    return join(main, '.git') === git.common && under(dir, [main]) ? main : null;
}

/**
 * The account whose agents have the worktree `dir` is in, which is named after
 * them (.claude/worktrees/gizmo), or null. A session resumed there takes that
 * account, so that no later agent of that name shares the worktree with it.
 * Only the path counts: an agent could put a .git of its own further down.
 */
function worktreeAccount(dir: string, { ws, accounts }: Pick<Origin, 'ws' | 'accounts'>): string | null {
    const name = /.*\/\.claude\/worktrees\/([^/]+)/.exec(dir)?.[1];
    return name ? accountNamed(name, { ws, accounts }) : null;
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
 *
 * To resume a session (`resume`), it may also be a linked worktree inside such
 * a checkout, where most agents' sessions run.
 */
export function repoDir(
    repo: string,
    {
        worktree,
        untrusted,
        panes,
        writable = [],
        readOnly = [],
        resume,
    }: {
        worktree: boolean;
        untrusted?: boolean;
        panes: readonly Pick<herdr.Pane, 'cwd'>[];
        writable?: readonly string[];
        readOnly?: readonly string[];
        resume?: string;
    },
): string {
    const dir = real(normalize(repo)).replace(/(.)\/+$/, '$1');
    if (untrusted) {
        const main = (resume && worktreeOf(dir)) || dir;
        // The nearest of `dirs` that holds p, as the length of its path.
        const nearest = (p: string, dirs: readonly string[]) =>
            Math.max(
                0,
                ...dirs
                    .filter(isAbsolute)
                    .map(real)
                    .filter((d) => under(p, [d]))
                    .map((d) => d.length),
            );
        const rw = nearest(main, writable);
        const inside = rw > 0 && rw < main.length && nearest(main, readOnly) <= rw;
        // Not real(p.cwd): an agent could have put a link in that place.
        const allowed = inside || panes.some((p) => p.cwd === main);
        // What was allowed for the checkout holds for a worktree in it, unless
        // a directory between the two is read-only.
        if (!allowed || nearest(dir, readOnly) > Math.max(nearest(dir, writable), main.length)) {
            throw new UsageError(
                `through Kronik's relay, --repo must be a repo inside one of the workspace's sandbox rw_dirs (and not in a directory it has read-only there), or one a pane in this workspace is in, and ${dir} is neither`,
            );
        }
        // A pane may be at a prompt in $HOME, or in /: neither is a project.
        if (!isMainCheckout(main) || main === real(homedir()) || main === '/') {
            throw new UsageError(`through Kronik's relay, --repo must be a repo's main checkout${resume ? ' or a worktree inside it' : ''}, and ${dir} isn't`);
        }
        return dir;
    }
    if (!worktree) {
        let st;
        try {
            st = statSync(dir);
        } catch (e) {
            throw new UsageError(`--repo ${dir}: ${codeOf(e) === 'ENOENT' ? 'no such directory' : messageOf(e)}`);
        }
        if (!st.isDirectory()) throw new UsageError(`--repo ${dir} is not a directory`);
        return dir;
    }
    try {
        return mainCheckout(dir);
    } catch (e) {
        throw new UsageError(`--repo ${dir} isn't in a git checkout (${messageOf(e)})`);
    }
}

/** Whether a workspace's agents start with `kronik sandbox`, not a launcher of the user's. */
const usesBundledSandbox = (ws: Pick<WorkspaceSettings, 'launcher'>) => ws.launcher?.[0] === KRONIK_BIN && ws.launcher[1] === 'sandbox';

/**
 * Check that Claude has a session of `dir` to resume, in the state directory
 * the new agent will use. Claude keeps a session's transcript in
 * projects/<dir, with a "-" for each other character than a letter or digit>,
 * cut at 200 characters and with a hash after it when that is longer.
 * `sandboxed` is whether it will run in Kronik's sandbox, for the error.
 */
export function checkSession(id: string, dir: string, env: NodeJS.ProcessEnv = process.env, { sandboxed = false } = {}): void {
    const state = env.CLAUDE_SANDBOX_HOME || env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    const projects = join(state, 'projects');
    let names: string[] = [];
    try {
        names = readdirSync(projects);
    } catch {
        // No sessions.
    }
    const kept = names.filter((name) => isFile(join(projects, name, `${id}.jsonl`)));
    const key = dir.replace(/[^A-Za-z0-9]/g, '-');
    if (kept.some((name) => name === key || (key.length > 200 && name.startsWith(`${key.slice(0, 200)}-`)))) return;
    if (kept.length) {
        throw new UsageError(
            `Claude doesn't keep session ${id} for ${dir}, but under ${kept.join(', ')} in ${projects}: give the directory that stands for with --repo`,
        );
    }
    throw new UsageError(
        `no session ${id} in ${projects}, where an agent started here keeps its sessions` +
            (sandboxed ? `; if your agents use another CLAUDE_SANDBOX_HOME, set it in the "env" of the workspace's sandbox block in Kronik's config` : ''),
    );
}

/** The directories a workspace's sandbox settings make read-only. */
const readOnlyDirs = ({ ref_dirs, project_root, env }: SandboxSettings): string[] =>
    [project_root, env.PROJECT_ROOT, ...ref_dirs, ...splitDirs(env.REF_DIRS), ...(env.RO_BINDS ?? '').split(':')].filter((d): d is string => Boolean(d));

/** Make Claude's worktree layout for a harness that doesn't: .claude/worktrees/<name>. */
function makeWorktree(repo: string, name: string): string {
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

/** Whether a pane's shell is at its prompt, with nothing running or suspended. */
function atPrompt(paneId: string): boolean {
    try {
        return herdr.shellIdle(paneId, { stopped: 'strict' });
    } catch {
        return false; // The pane went away.
    }
}

/**
 * The first tab a handoff may use again: { tab, pane }, or null. An agent that
 * Kronik started there exited, its title is still as that agent left it
 * (`vacated`), and the tab has no agent, and that pane is unfocused, at a bare
 * shell prompt that shows the agent gone, not suspended.
 */
export function findEmptyTab(tabs: readonly herdr.Tab[], panes: readonly herdr.Pane[], vacated = isVacated, idle = atPrompt): Spot | null {
    for (const tab of tabs) {
        const own = panes.filter((p) => p.tab_id === tab.tab_id);
        if (own.some((p) => p.agent || hasUnseenAgent(p))) continue;
        const pane = own.find((p) => !p.focused && vacated(p.pane_id, tab) && idle(p.pane_id));
        if (pane) return { tab, pane: pane.pane_id };
    }
    return null;
}

/**
 * The first pane of a tab that `--split` may use again: { tab, pane }, or null.
 * An earlier --split opened it, the agent started there has exited (`free`), and
 * it is unfocused, at a bare shell prompt. Never one the user opened.
 */
export function findFreeSplit(tab: herdr.Tab, panes: readonly herdr.Pane[], free = isFreeSplit, idle = atPrompt): Spot | null {
    const pane = panes.find((p) => p.tab_id === tab.tab_id && !p.agent && !p.focused && free(p.pane_id) && !hasUnseenAgent(p) && idle(p.pane_id));
    return pane ? { tab, pane: pane.pane_id } : null;
}

/** The exit code for an error from {@link handoff}. */
export const exitCodeFor = (e: unknown): number => (e instanceof UsageError ? 2 : e instanceof NoAccountError ? 3 : 1);

/**
 * Where a handoff is asked from, when it's this process's own pane: its
 * workspace, the asking agent (or null), the pane and the checkout to start from.
 */
function fromHere(): Origin {
    const workspaceId = herdr.ownWorkspaceId();
    if (!workspaceId) throw new Error('not in a Herdr workspace');
    const config = loadConfig();
    const workspace = herdr.getWorkspace(workspaceId);
    const ws = workspaceConfig(config, workspace);
    if (!ws) throw new Error(notSetUp(config, workspace));
    const accounts = converse.visibleAccounts();
    if (!accounts.length) {
        throw new Error("no converse accounts can be read here: none are set up yet, or this agent has only its daemon's socket");
    }
    const asker = process.env.HERDR_PANE_ID ? ownPaneAgent({ config, accounts }) : null;
    return { config, workspace, ws, accounts, asker, paneId: process.env.HERDR_PANE_ID, cwd: process.cwd() };
}

/**
 * Where a handoff is asked from, when the relay asks for the agent on an
 * account's socket: that agent, and the directory of its pane's shell
 * as Herdr reports it (`cwd`, not the agent's own `foreground_cwd`), which the
 * agent can't change. The new agent always runs under the workspace's
 * launcher. The asker may be sandboxed and able to write to that
 * checkout, its git config and hooks included, so `untrusted` says to run no
 * git there on the host.
 */
export function fromAgent(account: string): Origin {
    const config = loadConfig();
    const accounts = converse.listAccounts();
    const asker = agentForAccount(account, { config, accounts });
    if (!asker) throw new Error(`no agent is running as ${account}`);
    // The asker may be sandboxed: what it starts must be too.
    if (!asker.ws.launcher) {
        throw new Error(
            `workspace "${asker.ws.label}" has no sandbox or launcher in Kronik's config, so the relay won't start an agent, which would run unsandboxed`,
        );
    }
    const cwd = asker.pane.cwd;
    if (!cwd) throw new Error(`Herdr doesn't say which directory pane ${asker.pane.pane_id} is in`);
    // It's typed into a host shell when a tab is reused, like the note.
    if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(cwd)) {
        throw new UsageError(`the pane's directory has control characters in its name, so Kronik won't start an agent there`);
    }
    // Another agent that can write around it may have put the link there.
    if (real(cwd) !== cwd) {
        throw new UsageError(
            `the pane's directory, ${cwd}, is reached through a link to ${real(cwd)}, so Kronik won't start an agent there; cd to its real path in the pane first`,
        );
    }
    return { config, workspace: asker.workspace, ws: asker.ws, accounts, asker, paneId: asker.pane.pane_id, cwd, untrusted: true };
}

/**
 * True once Herdr sees the agent, false when the shell is back at its prompt.
 * For the bundled sandbox, return null on timeout unless Herdr has identified
 * the requested harness. A custom launcher may hide the agent from Herdr,
 * so without an expected harness a pane still busy at the deadline counts.
 */
export async function agentStarted(
    paneId: string,
    { harness, min = 2500, max = 30_000, every = 500 }: { harness?: Harness; min?: number; max?: number; every?: number } = {},
): Promise<boolean | null> {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
 * Start an agent for a task. `from` says where the handoff is asked from, or
 * is a function that returns it; by default it's this process's own pane.
 */
export async function handoff(opts: HandoffOptions, from: Origin | (() => Origin) = fromHere): Promise<HandoffResult> {
    validate(opts);
    // A session is resumed where it ran, never in a new worktree.
    return start(opts.resume ? { ...opts, worktree: false } : opts, typeof from === 'function' ? from() : from);
}

async function start(opts: CheckedOptions, { config, workspace, ws, accounts, asker, paneId, cwd, untrusted }: Origin): Promise<HandoffResult> {
    const since = Date.now();
    const { worktree = true, dryRun, resume } = opts;
    const tabs = herdr.listTabs(workspace.workspace_id);
    const panes = herdr.listPanes(workspace.workspace_id);
    const bundled = usesBundledSandbox(ws);
    // Not only in the new pane, once there is an account and a tab for it.
    if (bundled) checkSandboxRuns(opts.harness ?? 'claude');
    // With --repo, the agent starts there instead of where the asker is.
    if (opts.repo) {
        // A launcher of the user's may not give its agents the block's rw_dirs.
        const sb = untrusted && bundled ? sandboxSettings(config, ws.label) : null;
        cwd = repoDir(opts.repo, { worktree, untrusted, panes, writable: sb?.rw_dirs, readOnly: sb ? readOnlyDirs(sb) : [], resume });
    }
    // An agent could rename a worktree and put a link in its place. Only
    // Kronik's sandbox checks for that as it starts (KRONIK_START_DIR).
    if (resume && untrusted && !bundled && !isMainCheckout(cwd)) {
        throw new UsageError(
            `through Kronik's relay, a session can be resumed outside a repo's main checkout only with Kronik's own sandbox, not a launcher, and ${cwd} isn't a main checkout`,
        );
    }
    // A launcher of the user's may keep Claude's state anywhere.
    if (resume && (bundled || !ws.launcher)) {
        checkSession(
            resume,
            cwd,
            bundled ? { ...sandboxSettings(config, ws.label)?.env, ...process.env } : { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR },
            { sandboxed: bundled },
        );
    }
    const only = resume ? worktreeAccount(cwd, { ws, accounts }) : null;
    // A pane keeps its account, so one that has another isn't used again here,
    // nor one whose account's config can't be read.
    const usable = (id: string) => {
        const own = accountOfPane(id, ws, accounts);
        return (!only || own === only) && !(own && converse.accountRole(ws, own, accounts) === 'unreadable');
    };
    if (opts.split && !paneId) throw new UsageError('--split needs a Herdr pane to hand off from');
    const beside = opts.split && paneId ? { direction: opts.split, pane: paneId, tab: herdr.getTab(herdr.getPane(paneId).tab_id) } : null;
    const reuse = beside
        ? findFreeSplit(beside.tab, panes, (id) => isFreeSplit(id) && usable(id))
        : findEmptyTab(tabs, panes, (id, tab) => isVacated(id, tab) && usable(id));
    let claim: Claim;
    ({ result: claim, accounts } = await claimAccount(reuse?.pane ?? null, { config, ws, accounts, dryRun, only }));
    try {
        return await startAs(claim, opts, { workspace, ws, accounts, asker, cwd, untrusted, beside, reuse, since });
    } catch (e) {
        try {
            claim.release();
        } catch (failed) {
            console.error(`kronik: couldn't free the account ${claim.account}: ${messageOf(failed)}`);
        }
        throw e;
    }
}

/**
 * The new agent's account, made if none is free: { result: { account, give,
 * release }, accounts }, with the accounts there are by then. `give(paneId)`, just
 * before the launch, makes it a new pane's, and `release()` frees it if that
 * never came. A dry run takes none. `only` is the one account it may be, if set.
 */
async function claimAccount(
    paneId: string | null,
    { config, ws, accounts, dryRun, only }: Pick<Origin, 'config' | 'ws' | 'accounts'> & ClaimOptions,
): Promise<{ result: Claim; accounts: Accounts }> {
    const claim = (accounts: Accounts) => claimFrom(accounts, paneId, { ws, dryRun, only });
    if (!dryRun) return withAccount(claim, { config, ws, accounts });
    try {
        return { result: claim(accounts), accounts };
    } catch (e) {
        const name = e instanceof NoAccountError ? nextAccount({ config, ws, accounts }) : null;
        if (!name) throw e;
        throw new NoAccountError(`no XMPP account of "${ws.label}" is free, so this would first make ${name}`);
    }
}

interface ClaimOptions {
    dryRun?: boolean;
    only: string | null;
}

function claimFrom(accounts: Accounts, paneId: string | null, { ws, dryRun, only }: Pick<Origin, 'ws'> & ClaimOptions): Claim {
    if (dryRun) return { account: pickAccount(paneId, { ws, accounts, only }).account, give: () => {}, release: () => {} };
    if (!paneId) {
        const r = reserveAccount({ ws, accounts, only });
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
    const startedAt = Date.now();
    const account = assignAccount(paneId, { ws, accounts, only, now: startedAt });
    let given = false;
    return {
        account,
        give: () => {
            given = true;
        },
        // Unless another handoff has taken the pane since.
        release: () => given || noteExited(paneId, { startedAt }),
    };
}

interface StartOptions extends Omit<Origin, 'config' | 'paneId'> {
    /** With --split: the asker's pane and tab, and where the new pane goes. */
    beside: (Spot & { direction: Split }) | null;
    /** The pane to use again, if there is one. */
    reuse: Spot | null;
    /** When the handoff began, in ms. */
    since: number;
}

async function startAs(
    { account, give }: Claim,
    opts: CheckedOptions,
    { workspace, ws, accounts, asker, cwd, untrusted, beside, reuse, since }: StartOptions,
): Promise<HandoffResult> {
    const { harness = 'claude', worktree = true, dryRun } = opts;
    const sender = asker?.nick ?? 'another agent';
    const cfg = converse.accountConfig(account, accounts);
    const nick = agentName(account, cfg?.nick);
    if (!cfg || !nick) throw new Error(`the converse account ${account} has no name for an agent any more`);
    const talk = opts.breakout && asker?.nick && cfg.room ? { room: cfg.room, asker: { account: asker.account, nick: asker.nick } } : null;
    if (opts.breakout && !talk) {
        throw new UsageError(asker?.nick ? `--breakout needs a workspace room in ${account}'s converse config` : '--breakout needs an agent to hand off from');
    }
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
    const worktreeName = worktree ? nick : null;
    const worktreeDir = worktree && harness !== 'claude' ? join(repo, '.claude/worktrees', nick) : null;
    const title = opts.ref && parseRef(opts.ref).title;
    const label = title && title.length <= MAX_LABEL_TEXT ? composeLabel(nick, title) : nick;
    // On the command, not in a new tab's env: the tab's shell outlives the
    // agent, and the account may be another pane's by then.
    const commandLineFor = (breakout: string | null) => {
        const prompt = opts.resume ? resumePrompt({ sender, nick, account, split: opts.split }) : buildPrompt({ ...opts, harness, sender, worktree, breakout });
        const argv = agentCommand({ ...opts, harness, prompt, worktreeName, worktreeDir, launcher: ws.launcher });
        return ['env', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...argv].map(shq).join(' ');
    };

    if (dryRun) {
        // An example: a real handoff picks the name as it opens the room.
        const breakout = talk ? breakoutRoom(talk.room, talk.asker.nick, nick) : null;
        const where = reuse
            ? `use tab "${reuse.tab.label}" (${reuse.tab.tab_id}), pane ${reuse.pane}`
            : beside
              ? `split pane ${beside.pane} (${beside.direction}) of tab "${beside.tab.label}" (${beside.tab.tab_id})`
              : `open tab "${label}"`;
        const tab = (reuse ?? beside)?.tab;
        return {
            tab: tab?.label ?? label,
            tabId: tab?.tab_id ?? null,
            pane: reuse?.pane ?? null,
            nick,
            output:
                `Would ${where} in ${repo} as ${account} (${nick})` +
                `${breakout ? `, open the breakout room ${breakout}` : ''} and run:\n  ${commandLineFor(breakout)}`,
        };
    }
    let breakout: string | null = null;
    if (talk) {
        const jid = accounts.find((a) => a.name === account)?.jid;
        if (!jid) throw new Error(`the converse accounts don't say what ${account}'s JID is, so it can't join a breakout room`);
        let opened: Awaited<ReturnType<typeof openNewBreakout>>;
        try {
            opened = await openNewBreakout({ ...talk, agent: { account, nick, jid }, owner: cfg.owner, about: opts.ref });
        } catch (e) {
            throw new Error(`couldn't open the breakout room ${messageOf(e)}`);
        }
        breakout = opened.jid;
        if (opened.inviteError) console.error(`kronik: the user wasn't invited to ${breakout}: ${opened.inviteError}`);
    }
    const commandLine = commandLineFor(breakout);
    if (worktreeDir) makeWorktree(repo, nick);
    let tab: herdr.Tab;
    let pane: Pick<herdr.Pane, 'pane_id'>;
    // Making an account or a breakout room takes a while, in which the user may
    // have moved the asker's pane, also to another workspace.
    if (beside) {
        const now = herdr.getPane(beside.pane);
        if (now.workspace_id !== workspace.workspace_id) throw new Error('the pane to split moved to another workspace while this handoff started; try again');
        beside = { ...beside, pane: now.pane_id, tab: herdr.getTab(now.tab_id) };
    }
    // No agent runs there after all. The caller has an error to throw, which
    // a failure here mustn't replace.
    const nothingRuns = () => {
        try {
            endRuns((run) => run.pane !== pane.pane_id);
            noteExited(pane.pane_id);
            if (beside) noteSplitFailed(pane.pane_id);
        } catch (e) {
            console.error(`kronik: couldn't note that no agent runs in the tab: ${messageOf(e)}`);
        }
    };
    // Before the agent is launched, so that Herdr detecting it doesn't start
    // a later run, which would leave out what is sent to it until then.
    const launch = (command: string) => {
        // Not after: the agent may have renamed its tab by then.
        noteTitle(pane.pane_id, label);
        try {
            beginRun(account, { pane: pane.pane_id, tab: tab.tab_id, since });
        } catch (e) {
            console.error(`kronik: couldn't note when the agent started: ${messageOf(e)}`);
        }
        // In the asker's tab, only another --split may use the pane again.
        // Noted now, so that the hook for the agent's exit always finds it.
        try {
            if (beside) noteSplit(pane.pane_id);
        } catch (e) {
            console.error(`kronik: couldn't note that --split opened the pane: ${messageOf(e)}`);
        }
        try {
            herdr.runInPane(pane.pane_id, command);
        } catch (e) {
            nothingRuns();
            throw e;
        }
    };
    if (reuse) {
        tab = reuse.tab;
        pane = { pane_id: reuse.pane };
        // An agent may have started in another of its panes since it was picked.
        if (!beside && panesInUse(tab).some((p) => p.pane_id !== reuse.pane)) {
            throw new Error(`an agent started in tab "${tab.label}" while this handoff did; try again`);
        }
        // The user may have moved to the pane since, or moved it.
        const now = herdr.getPane(pane.pane_id);
        if (now.focused || (beside && now.tab_id !== beside.tab.tab_id)) {
            throw new Error(
                `pane ${pane.pane_id} ${now.focused ? 'has the focus now' : "is no longer in the asker's tab"}, so this handoff didn't use it; try again`,
            );
        }
        give(pane.pane_id);
        // Another handoff may have taken the pane since it was picked.
        if (!herdr.shellIdle(pane.pane_id) || herdr.getPane(pane.pane_id).agent) {
            throw new Error(`${beside ? `pane ${pane.pane_id}` : `tab "${tab.label}"`} was taken while this handoff started; try again`);
        }
        // The user may have left a command half typed, which the shell's
        // state doesn't show: Ctrl-C drops it, in any line editing mode. The
        // terminal flushes its input when it handles ^C, so wait for that
        // before typing.
        herdr.sendKeys(pane.pane_id, 'ctrl+c');
        await new Promise((r) => setTimeout(r, 300));
        // Its shell may be anywhere; Claude's --worktree needs the repo.
        launch(`cd ${shq(repo)} && ${commandLine}`);
    } else if (beside) {
        tab = beside.tab;
        pane = herdr.splitPane(beside.pane, { direction: beside.direction, cwd: repo });
        try {
            give(pane.pane_id);
        } catch (e) {
            nothingRuns();
            throw e;
        }
        launch(commandLine);
    } else {
        ({ tab, root_pane: pane } = herdr.createTab({ workspaceId: workspace.workspace_id, cwd: repo, label }));
        give(pane.pane_id);
        launch(commandLine);
    }
    const started = await agentStarted(pane.pane_id, { harness: usesBundledSandbox(ws) ? harness : undefined });
    if (!started) {
        // Exited: an agent the user runs there later starts its own run.
        if (started === false) nothingRuns();
        else if (beside) forgetSplit(pane.pane_id);
        const reason = started === null ? `Herdr did not detect ${harness} before the timeout` : `${harness} exited during startup`;
        const hint =
            opts.resume && ws.launcher && !usesBundledSandbox(ws)
                ? ` If it found no session ${opts.resume}, the launcher keeps Claude's state elsewhere than where that session ran.`
                : '';
        throw new Error(
            `${reason} in ${beside ? `pane ${pane.pane_id} of tab "${tab.label}"` : `tab "${label}"`}.${hint} Its pane shows:\n${herdr.readPane(pane.pane_id)}`,
        );
    }
    // The agent has started: nothing after this may fail the handoff, or a
    // retry would start a second one.
    try {
        // A tab an agent exited from still shows that agent's task.
        // Unless the agent has another title by now, or shares the tab.
        if (reuse && !beside) tab = { ...tab, label: giveTitle({ tab, pane, ws, nick }, titleOf(pane.pane_id, nick) ?? label) };
        if (beside) {
            // As for any agent that starts in a split: the user's own title stays.
            refreshTitle(tab.tab_id);
            tab = herdr.getTab(tab.tab_id);
        }
    } catch (e) {
        console.error(`kronik: the handoff worked, but the tab couldn't be renamed: ${messageOf(e)}`);
    }
    try {
        recordDelegate(asker?.account, account);
        if (!beside) noteStarted(pane.pane_id);
    } catch (e) {
        console.error(`kronik: the handoff worked, but Kronik couldn't note it: ${messageOf(e)}`);
    }
    return {
        tab: tab.label ?? label,
        tabId: tab.tab_id,
        pane: pane.pane_id,
        nick,
        output:
            `Started ${harness} in tab "${beside ? tab.label : label}" (${tab.tab_id}), ${beside && !reuse ? 'new ' : ''}pane ${pane.pane_id}, as ${nick}` +
            (breakout ? `. Talk with it in the breakout room ${breakout}` : ''),
    };
}
