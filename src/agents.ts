// From a Herdr pane to the agent in it: its name, XMPP account, room and owner.

import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { loadConfig, readState, writeState, recordFile, readRecords, removeRecord, type Config, type WorkspaceSettings } from './config.js';
import { workspaceConfig } from './workspace.js';
import { agentName } from './naming.js';
import {
    accountOfPane,
    assignAccount,
    freePanes,
    hasAccount,
    hasUnseenAgent,
    holdAccount,
    movedWithAgent,
    noteUnsandboxed,
    type Sandboxed,
    paneOfAccount,
    panesWithAccounts,
    sandboxedIn,
    startInPane,
} from './accounts.js';
import { repoOf } from './paths.js';
import { processes, type Process } from './processes.js';
import type { Run } from './runs.js';

type Accounts = readonly converse.Account[];

/** An agent in a pane. */
export interface Agent {
    tab: herdr.Tab;
    workspace: herdr.Workspace;
    ws: WorkspaceSettings;
    nick: string | null;
    account: string;
    room: string | null;
    owner: string | null;
    pane: herdr.Pane;
}

/** The same with what its own process needs to know. */
export interface PaneAgent extends Agent {
    restrictedDir: string | null;
    fromEnv: boolean;
}

interface LookupOptions {
    config?: Config;
    accounts?: Accounts;
}

interface PaneOptions extends LookupOptions {
    assign?: boolean;
    start?: { pid: number; name?: string | null };
}

/** An agent of a tab, for `kronik tabs --json`. */
export interface TabAgent {
    name: string | null;
    account: string | null;
    own: boolean;
    title: string | null;
    state: string | null;
    /** Null when that isn't known, or it has exited. */
    sandboxed: Sandboxed;
    repo: string | null;
}

export interface TabDetails {
    tab: string;
    label: string;
    own: boolean;
    agents: TabAgent[];
}

const nameOf = (account: string, cfg: converse.AccountConfig | null) => agentName(account, cfg?.nick);

/**
 * The agent for a pane, or null when Kronik doesn't apply: the workspace isn't
 * configured, or the pane has no account. With `assign`, for an agent that
 * starts or runs in the pane, a pane that has none gets one, and the one it has
 * is held for the agent as if it just started: only use it for an agent. With
 * `start`, { pid, name }, that process is becoming an agent there now (see
 * startInPane), and the pane gets the workspace's agent called `name`, if
 * there is one: throws AccountBusyError when that runs in another pane.
 */
export function agentForPane(paneId: string, { config = loadConfig(), accounts, assign = false, start }: PaneOptions = {}): PaneAgent | null {
    // Herdr finds a pane that moved to another workspace by its old id too,
    // which its shell still has: from here on, only what Herdr says counts.
    const pane = herdr.getPane(paneId);
    const id = pane.pane_id;
    const tab = herdr.getTab(pane.tab_id);
    const workspace = herdr.getWorkspace(tab.workspace_id);
    const ws = workspaceConfig(config, workspace);
    if (!ws) return null;
    if (!hasAccount(id) && !assign && !start) return null;
    accounts ??= converse.visibleAccounts();
    let account = accountOfPane(id, ws, accounts);
    if (!account && !assign && !start) return null;
    // An agent with only its daemon's socket sees no accounts: it keeps its own.
    if (start && accounts.length) {
        const only = start.name ? accountNamed(start.name, { ws, accounts }) : null;
        account = startInPane(id, { ws, accounts, only, pid: start.pid });
    } else if (assign && (!account || accounts.length)) {
        const known = accounts.some((a) => a.name === account);
        if (!account || !known || !stillHeld(id, account)) account = assignAccount(id, { ws, accounts });
    }
    const cfg = account ? converse.accountConfig(account, accounts) : null;
    if (!account || !cfg) return null;
    // An agent in no sandbox may be the one that starts this one.
    if (start) noteOwnProcess(id, account);
    return {
        tab,
        workspace,
        ws,
        nick: nameOf(account, cfg),
        account,
        room: cfg.room,
        owner: cfg.owner,
        restrictedDir: cfg.restrictedDir ?? null,
        fromEnv: Boolean(cfg.fromEnv),
        pane,
    };
}

/**
 * The agent in this process's own pane, by HERDR_PANE_ID, or null as above.
 * Typed by the user at a shell's prompt there, `assign` gives that pane none:
 * it is for the one agent beside it in the tab, if there is one, else for the
 * one that exited there. Else the agent runs this itself, so it is noted that
 * no sandbox keeps it from Kronik's state.
 */
export function ownPaneAgent({ assign = false, ...opts }: PaneOptions = {}): PaneAgent | null {
    const id = ownPaneId();
    if (!assign || !typedInShell(id)) {
        const agent = agentForPane(id, { assign, ...opts });
        if (assign && agent) noteOwnProcess(agent.pane.pane_id, agent.account);
        return agent;
    }
    const pane = herdr.getPane(id);
    const beside = panesInUse(herdr.getTab(pane.tab_id)).filter((p) => p.pane_id !== pane.pane_id);
    return agentForPane(beside.length === 1 ? beside[0].pane_id : id, opts);
}

/** Whether the pane's own shell started this process: an agent would stand between the two. */
function typedInShell(paneId: string): boolean {
    try {
        return !herdr.getPane(paneId).agent && herdr.shellPid(paneId) === process.ppid;
    } catch {
        return false; // Herdr can't say.
    }
}

function noteOwnProcess(paneId: string, account: string): void {
    try {
        noteUnsandboxed(paneId, account, herdr.shellPid(paneId));
    } catch {
        // Herdr can't say, or the state can't be written: it stays unknown.
    }
}

export function ownPaneId(): string {
    const id = process.env.HERDR_PANE_ID;
    if (!herdr.inHerdr() || !id) throw new Error('not in a Herdr pane');
    return id;
}

function stillHeld(paneId: string, account: string): boolean {
    try {
        return holdAccount(paneId, account);
    } catch {
        return true; // A state dir this agent can't write: it keeps its account.
    }
}

/**
 * The account of a workspace's agent, by its name, or null. Throws when none
 * has it but an account's config can't be read, since it may be that one.
 */
export function accountNamed(name: string, { ws, accounts }: { ws: Pick<WorkspaceSettings, 'room'>; accounts: Accounts }): string | null {
    let unread: unknown = null;
    for (const { name: a } of accounts) {
        try {
            const cfg = converse.accountConfig(a, accounts);
            if (converse.accountRole(ws, a, accounts) === 'agent' && nameOf(a, cfg) === name) return a;
        } catch (e) {
            unread ??= e;
        }
    }
    if (unread) throw unread;
    return null;
}

/**
 * Every agent in the configured workspaces: the panes with an account that
 * Herdr sees an agent in.
 */
export function allAgents({ config = loadConfig(), accounts = converse.listAccounts() }: LookupOptions = {}): Agent[] {
    const names = new Set(accounts.map((a) => a.name));
    const live = herdr.listWorkspaces();
    const workspaces = live.map((workspace) => ({ workspace, ws: workspaceConfig(config, workspace, { live }) }));
    const panes = herdr.listPanes().filter((p) => p.agent);
    const tabs = new Map(herdr.listTabs().map((t) => [t.tab_id, t]));
    const out: Agent[] = [];
    for (const { workspace, ws } of workspaces) {
        if (!ws) continue;
        for (const pane of panes.filter((p) => p.workspace_id === workspace.workspace_id)) {
            const tab = tabs.get(pane.tab_id);
            const account = tab && accountOfPane(pane.pane_id, ws, accounts);
            if (!account || !names.has(account)) continue;
            const cfg = converse.accountConfig(account, accounts);
            if (!cfg) continue;
            out.push({ tab, workspace, ws, nick: nameOf(account, cfg), account, room: cfg.room, owner: cfg.owner, pane });
        }
    }
    return out;
}

/** The panes of a tab with a running agent, whether or not Herdr shows it. */
export const panesInUse = (tab: Pick<herdr.Tab, 'tab_id' | 'workspace_id'>): herdr.Pane[] =>
    herdr.listPanes(tab.workspace_id).filter((p) => p.tab_id === tab.tab_id && (p.agent || hasUnseenAgent(p)));

/** The running agents of a tab that have a name, as they stand in it. */
export function agentsIn(
    tab: Pick<herdr.Tab, 'tab_id' | 'workspace_id'>,
    ws: Pick<WorkspaceSettings, 'room'>,
    { accounts = converse.visibleAccounts() }: { accounts?: Accounts } = {},
): { pane: herdr.Pane; nick: string }[] {
    return panesInUse(tab).flatMap((pane) => {
        const account = accountOfPane(pane.pane_id, ws, accounts);
        const nick = account && nameIfReadable(account, accounts);
        return nick ? [{ pane, nick }] : [];
    });
}

export const LABELS = 'labels';

/**
 * The title the agent `nick` in a pane last gave its tab, whether or not the
 * tab shows it (see titles.js), or null. Not that of an agent with another
 * name, which was in the pane before.
 */
export function titleOf(paneId: string, nick: string | null | undefined): string | null {
    const title = readState<string | null>(recordFile(LABELS, paneId), null);
    return nick && (title === nick || title?.startsWith(`${nick}: `)) ? title : null;
}

/**
 * Every tab of a workspace, for `kronik tabs --json`, with the agents of its
 * panes. `asker` is the asking agent's pane. A pane keeps its name and
 * account after its agent exits, but then has no `state` (Herdr's status of
 * the agent, or "unknown" for one Herdr doesn't show) and no `repo`. `name` is
 * null too when the account's config can't be read. Sandboxed agents see all
 * of this, so add nothing they shouldn't learn of another tab.
 */
export function tabsOf(
    workspace: herdr.Workspace,
    asker: Pick<herdr.Pane, 'pane_id' | 'tab_id'>,
    { config = loadConfig(), accounts }: LookupOptions = {},
): TabDetails[] {
    const ws = workspaceConfig(config, workspace);
    const known = accounts ?? (ws ? converse.visibleAccounts() : []);
    const panes = herdr.listPanes(workspace.workspace_id);
    let all: ReadonlyMap<number, Process> = new Map();
    try {
        all = processes();
    } catch {
        // Then it isn't known who is sandboxed.
    }
    const agentOf = (pane: herdr.Pane): TabAgent | null => {
        let account = ws && accountOfPane(pane.pane_id, ws, known);
        // Accounts that can be read and lack this one mean it's gone.
        if (known.length && !known.some((a) => a.name === account)) account = null;
        if (!account && !pane.agent) return null;
        const running = pane.agent || hasUnseenAgent(pane);
        const name = account && nameIfReadable(account, known);
        return {
            name,
            account,
            own: pane.pane_id === asker.pane_id,
            title: titleOf(pane.pane_id, name),
            state: running ? (pane.agent_status ?? 'unknown') : null,
            sandboxed: running ? sandboxedIn(pane.pane_id, { all }) : null,
            // The shell's directory, not the agent's own (`foreground_cwd`).
            repo: running ? repoOf(pane.cwd) : null,
        };
    };
    return herdr.listTabs(workspace.workspace_id).map((tab) => ({
        tab: tab.tab_id,
        label: tab.label,
        own: tab.tab_id === asker.tab_id,
        agents: panes
            .filter((p) => p.tab_id === tab.tab_id)
            .map(agentOf)
            .filter((a) => a !== null),
    }));
}

/** An agent's name, or null when its account's config can't be read: one bad config mustn't hide every tab. */
function nameIfReadable(account: string, accounts: Accounts): string | null {
    try {
        const cfg = converse.accountConfig(account, accounts);
        // From the environment, an account comes without its name.
        return cfg && !cfg.fromEnv ? nameOf(account, cfg) : null;
    } catch {
        return null;
    }
}

/** The labels of a workspace's tabs, for `kronik tabs`. */
export const labelsOf = (workspaceId: string): string[] => herdr.listTabs(workspaceId).map((t) => t.label);

/** The agent running as an account, or null: the asker on its relay socket. */
export const agentForAccount = (account: string, opts?: LookupOptions): Agent | null => allAgents(opts).find((a) => a.account === account) ?? null;

/**
 * The pane an account belongs to, whether or not Herdr shows an agent in it
 * yet, or null.
 */
export function paneForAccount(account: string, { config = loadConfig(), accounts }: LookupOptions = {}): Omit<Agent, 'room' | 'owner'> | null {
    const paneId = paneOfAccount(account);
    const pane = paneId && herdr.listPanes().find((p) => p.pane_id === paneId);
    const tab = pane && herdr.listTabs().find((t) => t.tab_id === pane.tab_id);
    if (!pane || !tab) return null;
    const live = herdr.listWorkspaces();
    const workspace = live.find((w) => w.workspace_id === tab.workspace_id);
    const ws = workspaceConfig(config, workspace ?? null, { live });
    if (!workspace || !ws) return null;
    accounts ??= converse.visibleAccounts();
    if (accountOfPane(pane.pane_id, ws, accounts) !== account) return null;
    return { tab, workspace, ws, nick: nameOf(account, converse.accountConfig(account, accounts)), account, pane };
}

// The panes `kronik handoff` started an agent in: vacated/<pane id>.json, {}
// and, once that agent exits and leaves its shell, its tab's title then:
// { label }. While the title stays as the agent left it, a handoff may start an
// agent there again; a title the user changed says the tab is theirs. Only
// panes Kronik started an agent in are marked, never one where the user ran
// an agent themselves.
const VACATED = 'vacated';
const vacatedFile = (paneId: string) => recordFile(VACATED, paneId);

const vacatedMark = (paneId: string) => readState<{ label?: unknown } | null>(vacatedFile(paneId), null);

/** `kronik handoff` started an agent in this pane. */
export const noteStarted = (paneId: string): void => writeState(vacatedFile(paneId), {});

/**
 * An agent exited from this pane: free it, if `kronik handoff` started that
 * agent. Only once: an agent the user later runs in that pane themselves
 * doesn't free it again. Without a `label` it isn't freed at all.
 */
export function markVacated(paneId: string, label?: string): void {
    const mark = vacatedMark(paneId);
    if (!mark || mark.label !== undefined) return;
    if (label === undefined) removeRecord(VACATED, paneId);
    else writeState(vacatedFile(paneId), { label });
}

/** The agent in a pane has exited: the next one there has no title yet. */
export const forgetTitle = (paneId: string): void => removeRecord(LABELS, paneId);

/** Whether an agent that Kronik started exited from this pane, and its tab's title is still as it was then. */
export function isVacated(paneId: string, tab: Pick<herdr.Tab, 'label'>): boolean {
    const label = vacatedMark(paneId)?.label;
    return typeof label === 'string' && label === tab.label;
}

// The panes `kronik handoff --split` opened: splits/<pane id>.json, {} and,
// once the agent it started there exits, { free: true }. The next --split in
// that tab may then use the pane. Its tab's title says nothing here, since it
// changes with each agent that comes or goes.
const SPLITS = 'splits';
// How long after a failed start its exit hook may still come: it logs the
// agent out before it frees the pane.
const LATE_EXIT_MS = 10_000;
const splitMark = (paneId: string) => readState<{ free?: boolean; failedAt?: number } | null>(recordFile(SPLITS, paneId), null);

/** `kronik handoff --split` is about to start an agent in this pane, which it opened. */
export const noteSplit = (paneId: string): void => writeState(recordFile(SPLITS, paneId), {});

/** The agent `kronik handoff --split` was to start in this pane never ran, or exited as it started. */
export const noteSplitFailed = (paneId: string): void => writeState(recordFile(SPLITS, paneId), { free: true, failedAt: Date.now() });

/**
 * An agent exited from this pane. Only the first frees it, as in markVacated:
 * a later one was the user's, unless it's the one that just failed to start.
 */
export function freeSplit(paneId: string): void {
    const mark = splitMark(paneId);
    if (mark?.failedAt && Date.now() - mark.failedAt < LATE_EXIT_MS) return;
    if (mark?.free) removeRecord(SPLITS, paneId);
    else if (mark) writeState(recordFile(SPLITS, paneId), { free: true });
}

/** Kronik can't tell whether the agent --split was to start in this pane runs, so the pane isn't used again. */
export const forgetSplit = (paneId: string): void => removeRecord(SPLITS, paneId);

/**
 * Whether a pane that --split opened has had no agent since the one Kronik
 * started there exited. Not while the exit hook of a failed start may still
 * come, which would end the run of the next agent there.
 */
export function isFreeSplit(paneId: string): boolean {
    const mark = splitMark(paneId);
    return mark?.free === true && !(mark.failedAt && Date.now() - mark.failedAt < LATE_EXIT_MS);
}

// What Kronik keeps by pane, besides the accounts. For labels, see titles.js.
const BY_PANE = [VACATED, SPLITS, LABELS];

/**
 * The panes Kronik has something noted for that Herdr no longer has, as a set
 * of ids, with those of `tabId`, a tab that closed. When Herdr lists none at
 * all it may not have restored them, so then only those last known in that tab.
 * Not one that moved to another workspace, while its agent runs.
 */
export function closedPanes(tabId?: string | null): Set<string> {
    const runs = readRecords<Run>('runs').flatMap(([, r]) => r || []);
    // Read before Herdr's list, so that a pane opened meanwhile isn't missed there.
    const known = [...panesWithAccounts().map(([id]) => id), ...BY_PANE.flatMap((d) => readRecords(d).map(([id]) => id)), ...runs.map((r) => r.pane)];
    const panes = herdr.listPanes();
    const live = new Set(panes.filter((p) => p.tab_id !== tabId).map((p) => p.pane_id));
    if (!panes.length) return new Set(tabId ? runs.filter((r) => r.tab === tabId).map((r) => r.pane) : []);
    return new Set([...new Set(known)].filter((id) => !live.has(id) && !movedWithAgent(id)));
}

/** Forget all that is kept of the panes in `gone`, a set of ids, and free their accounts. */
export function forgetPanes(gone: ReadonlySet<string>): void {
    for (const dir of BY_PANE) for (const id of gone) removeRecord(dir, id);
    freePanes(gone);
}
