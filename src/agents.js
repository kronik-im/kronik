// From a Herdr tab to the agent in it: its number, nickname, XMPP account,
// room and owner.

import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, workspaceConfig, readState, writeState, stateDir } from './config.js';
import { tabNumber, nickFor, accountFor } from './naming.js';

/**
 * The agent for a tab, or null when Kronik doesn't apply: the workspace isn't
 * configured, the tab has no number, or there is no account for it.
 */
export function agentForTab(tabId, { config = loadConfig(), accounts } = {}) {
    const tab = herdr.getTab(tabId);
    const workspace = herdr.getWorkspace(tab.workspace_id);
    const ws = workspaceConfig(config, workspace);
    const n = tabNumber(tab.label);
    if (!ws || n === null || n > config.max_tabs) return null;
    const account = accountFor(ws.account_prefix, n);
    const cfg = converse.accountConfig(account, accounts ?? converse.visibleAccounts());
    if (!cfg) return null;
    return { tab, workspace, ws, n, nick: nickFor(n), account, room: cfg.room, owner: cfg.owner, restrictedDir: cfg.restrictedDir ?? null, fromEnv: Boolean(cfg.fromEnv) };
}

export function agentForPane(paneId, opts) {
    const pane = herdr.getPane(paneId);
    const agent = agentForTab(pane.tab_id, opts);
    // Only a pane with an agent in it: one whose agent exited is forgotten.
    if (agent && pane.agent) rememberPane(paneId, agent.account, pane.tab_id);
    return agent && { ...agent, pane };
}

/**
 * Every agent tab in the configured workspaces: tabs with a number, an
 * account, and a pane Herdr sees an agent in.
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
            const n = tabNumber(tab.label);
            const pane = herdr.agentPane(panes, tab.tab_id);
            if (n === null || n > config.max_tabs || !pane) continue;
            const account = accountFor(ws.account_prefix, n);
            if (!names.has(account)) continue;
            const cfg = converse.accountConfig(account, accounts);
            rememberPane(pane.pane_id, account, tab.tab_id);
            out.push({ tab, workspace, ws, n, nick: nickFor(n), account, room: cfg.room, owner: cfg.owner, pane });
        }
    }
    return out;
}

/** The agent running as an account, or null: the asker on its relay socket. */
export const agentForAccount = (account, opts) => allAgents(opts).find((a) => a.account === account) ?? null;

/**
 * The tab an account belongs to, by its configured workspace and tab number,
 * whether or not Herdr shows an agent in it yet: { tab, workspace, ws, n,
 * nick, account }, or null. Of two tabs with that number, one with an agent.
 */
export function tabForAccount(account, { config = loadConfig() } = {}) {
    const live = herdr.listWorkspaces();
    for (const workspace of live) {
        const ws = workspaceConfig(config, workspace, { live });
        const n = ws && account.startsWith(`${ws.account_prefix}-tab-`) ? tabNumber(account.slice(ws.account_prefix.length + 5)) : null;
        if (n === null || n > config.max_tabs || accountFor(ws.account_prefix, n) !== account) continue;
        const tabs = herdr.listTabs(workspace.workspace_id).filter((t) => tabNumber(t.label) === n);
        if (!tabs.length) return null;
        const panes = tabs.length > 1 ? herdr.listPanes(workspace.workspace_id) : [];
        const tab = tabs.find((t) => herdr.agentPane(panes, t.tab_id)) ?? tabs[0];
        return { tab, workspace, ws, n, nick: nickFor(n), account };
    }
    return null;
}

// Which account and tab an agent's pane belonged to, for when Herdr reports
// the pane or its tab closed and can no longer say. Closing a tab sends only
// tab.closed, not pane.closed for its panes.
function rememberPane(paneId, account, tabId) {
    const panes = readState('panes.json', {});
    if (panes[paneId]?.account === account && panes[paneId]?.tab === tabId) return;
    panes[paneId] = { account, tab: tabId };
    writeState('panes.json', panes);
}

// The tab `kronik handoff` last started each account's agent in: { tab }, and
// once that agent exits and leaves its shell, the tab's label then: { tab,
// label }. While the label stays as the agent left it, a handoff may start an
// agent there again; a label the user changed says the tab is theirs. Only
// tabs Kronik started an agent in are marked, never one where the user ran
// an agent themselves. One file per account, so that no write races another.
const VACATED = 'vacated';
const vacatedFile = (account) => `${VACATED}/${account}.json`;
const markFor = (account) => readState(vacatedFile(account), null);

/** `kronik handoff` started this account's agent in this tab. */
export const noteStarted = (account, tab) => writeState(vacatedFile(account), { tab });

/**
 * This account's agent exited from this tab: free it, if `kronik handoff`
 * started it there. Only once: an agent the user later runs in that tab
 * themselves doesn't free it again.
 */
export function markVacated(account, tab, label) {
    const mark = markFor(account);
    if (mark?.tab === tab && mark.label === undefined) writeState(vacatedFile(account), { tab, label });
}

/** The tab this account's agent exited from, and its label then, or null. */
export const vacatedTab = (account) => {
    const mark = markFor(account);
    return typeof mark?.label === 'string' ? mark : null;
};

/** Drop the marks of tabs that don't pass `keep`, such as a tab that closed. */
export function dropVacated(keep) {
    let names = [];
    try {
        names = readdirSync(join(stateDir(), VACATED));
    } catch {
        return; // None yet.
    }
    // Not writeState's temp files, which a handoff is about to rename.
    for (const name of names.filter((n) => n.endsWith('.json'))) {
        const mark = readState(join(VACATED, name), null);
        if (keep(mark?.tab)) continue;
        // A handoff may have written the file since: read it again first.
        if (readState(join(VACATED, name), null)?.tab === mark?.tab) rmSync(join(stateDir(), VACATED, name), { force: true });
    }
}

/** Forget the panes that match, and return what they were: [{ account, tab }]. */
function forget(match) {
    const panes = readState('panes.json', {});
    const gone = Object.entries(panes).filter(([id, p]) => match(id, p));
    if (!gone.length) return [];
    for (const [id] of gone) delete panes[id];
    writeState('panes.json', panes);
    return gone.map(([, p]) => p);
}

export const forgetPane = (paneId) => forget((id) => id === paneId);
export const forgetTab = (tabId) => forget((_, p) => p.tab === tabId);
