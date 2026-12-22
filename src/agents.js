// From a Herdr tab to the agent in it: its name, XMPP account, room and owner.

import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { loadConfig, workspaceConfig, readState, writeState, recordFile, readRecords, removeRecord, removeRecordIfSame } from './config.js';
import { accountNumber, accountsOf, nickFor } from './naming.js';
import { accountOfTab, assignAccount, holdAccount, startInTab, tabOfAccount, unseenAgentPane } from './accounts.js';
import { repoOf } from './paths.js';

const nameOf = (ws, account, cfg) => nickFor(accountNumber(ws.account_prefix, account), cfg?.nick);

/**
 * The agent for a tab, or null when Kronik doesn't apply: the workspace isn't
 * configured, or the tab has no account. With `assign`, for an agent that
 * starts or runs in the tab, a tab that has none gets one, and the one it has
 * is held for the agent as if it just started: only use it for an agent. With
 * `start`, { pane, alone, name }, an agent is starting there now (see
 * startInTab), and the tab becomes the workspace's agent called `name`, if
 * there is one: throws AccountBusyError when that runs in another tab.
 */
export function agentForTab(tabId, { config = loadConfig(), accounts, assign = false, start } = {}) {
    const tab = herdr.getTab(tabId);
    const workspace = herdr.getWorkspace(tab.workspace_id);
    const ws = workspaceConfig(config, workspace);
    if (!ws) return null;
    let account = accountOfTab(tabId, ws.account_prefix);
    if (!account && !assign && !start) return null;
    accounts ??= converse.visibleAccounts();
    // An agent with only its daemon's socket sees no accounts: it keeps its own.
    if (start && accounts.length) {
        const only = start.name ? accountNamed(start.name, { ws, accounts }) : null;
        account = startInTab(tabId, { ws, accounts, only, pane: start.pane, alone: start.alone });
    } else if (assign && (!account || accounts.length)) {
        const known = accounts.some((a) => a.name === account);
        if (!known || !stillHeld(tabId, account)) account = assignAccount(tabId, { ws, accounts });
    }
    const cfg = converse.accountConfig(account, accounts);
    if (!cfg) return null;
    return { tab, workspace, ws, nick: nameOf(ws, account, cfg), account, room: cfg.room, owner: cfg.owner, restrictedDir: cfg.restrictedDir ?? null, fromEnv: Boolean(cfg.fromEnv) };
}

function stillHeld(tabId, account) {
    try {
        return holdAccount(tabId, account);
    } catch {
        return true; // A state dir this agent can't write: it keeps its account.
    }
}

/**
 * The account of a workspace's agent, by its name, or null. Throws when none
 * has it but an account's config can't be read, since it may be that one.
 */
export function accountNamed(name, { ws, accounts }) {
    let unread = null;
    for (const a of accountsOf(ws.account_prefix, accounts.map((a) => a.name))) {
        try {
            if (nameOf(ws, a, converse.accountConfig(a, accounts)) === name) return a;
        } catch (e) {
            unread ??= e;
        }
    }
    if (unread) throw unread;
    return null;
}

export function agentForPane(paneId, opts) {
    const pane = herdr.getPane(paneId);
    const agent = agentForTab(pane.tab_id, opts);
    // Only a pane with an agent in it: one whose agent exited is forgotten.
    if (agent && pane.agent) rememberPane(paneId, agent.account, pane.tab_id);
    return agent && { ...agent, pane };
}

/**
 * Every agent tab in the configured workspaces: tabs with an account, and a
 * pane Herdr sees an agent in.
 */
export function allAgents({ config = loadConfig(), accounts = converse.listAccounts() } = {}) {
    const names = new Set(accounts.map((a) => a.name));
    const live = herdr.listWorkspaces();
    const workspaces = live.map((w) => [w, workspaceConfig(config, w, { live })]).filter(([, ws]) => ws);
    const panes = herdr.listPanes();
    const tabs = herdr.listTabs();
    const out = [];
    for (const [workspace, ws] of workspaces) {
        for (const tab of tabs.filter((t) => t.workspace_id === workspace.workspace_id)) {
            const pane = herdr.agentPane(panes, tab.tab_id);
            const account = pane && accountOfTab(tab.tab_id, ws.account_prefix);
            if (!account || !names.has(account)) continue;
            const cfg = converse.accountConfig(account, accounts);
            rememberPane(pane.pane_id, account, tab.tab_id);
            out.push({ tab, workspace, ws, nick: nameOf(ws, account, cfg), account, room: cfg.room, owner: cfg.owner, pane });
        }
    }
    return out;
}

/**
 * Every tab of a workspace, for `kronik tabs --json`: [{ tab, label, own,
 * name, account, state, repo }]. `ownTabId` is the asker's tab. A tab keeps
 * its name and account after its agent exits, but then has no `state` (Herdr's
 * status of the agent, or "unknown" for one Herdr doesn't show) and no `repo`,
 * so its label is left over. `name` is null too when the account's config
 * can't be read. Sandboxed agents see all of this, so add nothing they
 * shouldn't learn of another tab.
 */
export function tabsOf(workspace, ownTabId, { config = loadConfig(), accounts } = {}) {
    const ws = workspaceConfig(config, workspace);
    if (ws) accounts ??= converse.visibleAccounts();
    const panes = herdr.listPanes(workspace.workspace_id);
    return herdr.listTabs(workspace.workspace_id).map((tab) => {
        let account = ws && accountOfTab(tab.tab_id, ws.account_prefix);
        // Accounts that can be read and lack this one mean it's gone.
        if (accounts?.length && !accounts.some((a) => a.name === account)) account = null;
        const own = panes.filter((p) => p.tab_id === tab.tab_id);
        const pane = herdr.agentPane(own, tab.tab_id) ?? (account && unseenAgentPane(account, own));
        return {
            tab: tab.tab_id,
            label: tab.label,
            own: tab.tab_id === ownTabId,
            name: account && nameIfReadable(ws, account, accounts),
            account,
            state: pane ? (pane.agent_status ?? 'unknown') : null,
            // The shell's directory, not the agent's own (`foreground_cwd`).
            repo: pane ? repoOf(pane.cwd) : null,
        };
    });
}

/** An agent's name, or null when its account's config can't be read: one bad config mustn't hide every tab. */
function nameIfReadable(ws, account, accounts) {
    try {
        const cfg = converse.accountConfig(account, accounts);
        // From the environment, an account comes without its name.
        return cfg && !cfg.fromEnv ? nameOf(ws, account, cfg) : null;
    } catch {
        return null;
    }
}

/** The labels of a workspace's tabs, for `kronik tabs`. */
export const labelsOf = (workspaceId) => herdr.listTabs(workspaceId).map((t) => t.label);

/** The agent running as an account, or null: the asker on its relay socket. */
export const agentForAccount = (account, opts) => allAgents(opts).find((a) => a.account === account) ?? null;

/**
 * The tab an account belongs to, whether or not Herdr shows an agent in it
 * yet: { tab, workspace, ws, nick, account }, or null.
 */
export function tabForAccount(account, { config = loadConfig(), accounts } = {}) {
    const tabId = tabOfAccount(account);
    const tab = tabId && herdr.listTabs().find((t) => t.tab_id === tabId);
    if (!tab) return null;
    const live = herdr.listWorkspaces();
    const workspace = live.find((w) => w.workspace_id === tab.workspace_id);
    const ws = workspaceConfig(config, workspace, { live });
    if (!ws || accountOfTab(tabId, ws.account_prefix) !== account) return null;
    return { tab, workspace, ws, nick: nameOf(ws, account, converse.accountConfig(account, accounts)), account };
}

// Which account and tab an agent's pane belonged to, for when Herdr reports
// the pane or its tab closed and can no longer say. Closing a tab sends only
// tab.closed, not pane.closed for its panes.
const PANES = 'panes';

function rememberPane(paneId, account, tabId) {
    const file = recordFile(PANES, paneId);
    const known = readState(file, null);
    if (known?.account !== account || known.tab !== tabId) writeState(file, { account, tab: tabId });
}

// The tabs `kronik handoff` started an agent in: vacated/<tab id>.json, {}
// and, once that agent exits and leaves its shell, the tab's title then:
// { label }. While the title stays as the agent left it, a handoff may start an
// agent there again; a title the user changed says the tab is theirs. Only
// tabs Kronik started an agent in are marked, never one where the user ran
// an agent themselves.
const VACATED = 'vacated';
const vacatedFile = (tabId) => recordFile(VACATED, tabId);

/** `kronik handoff` started an agent in this tab. */
export const noteStarted = (tabId) => writeState(vacatedFile(tabId), {});

/**
 * An agent exited from this tab: free it, if `kronik handoff` started that
 * agent. Only once: an agent the user later runs in that tab themselves
 * doesn't free it again.
 */
export function markVacated(tabId, label) {
    const mark = readState(vacatedFile(tabId), null);
    if (mark && mark.label === undefined) writeState(vacatedFile(tabId), { label });
}

/** Whether an agent that Kronik started exited from this tab, and its title is still as it was then. */
export function isVacated(tab) {
    const label = readState(vacatedFile(tab.tab_id), null)?.label;
    return typeof label === 'string' && label === tab.label;
}

/** Drop the marks of tabs that don't pass `keep`, such as a tab that closed. */
export function dropVacated(keep) {
    for (const [tabId, mark] of readRecords(VACATED)) {
        if (!keep(tabId)) removeRecordIfSame(VACATED, tabId, mark);
    }
}

/** Forget the panes that match, and return what they were: [{ account, tab }]. */
function forget(match) {
    const gone = readRecords(PANES).filter(([id, p]) => p && match(id, p));
    for (const [id] of gone) removeRecord(PANES, id);
    return gone.map(([, p]) => p);
}

export const forgetPane = (paneId) => forget((id) => id === paneId);
export const forgetTab = (tabId) => forget((_, p) => p.tab === tabId);
