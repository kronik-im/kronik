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
    return { tab, workspace, ws, n, nick: nickFor(n), account, room: cfg.room, owner: cfg.owner, fromEnv: Boolean(cfg.fromEnv) };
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

// Which account and tab an agent's pane belonged to, for when Herdr reports
// the pane or its tab closed and can no longer say. Closing a tab sends only
// tab.closed, not pane.closed for its panes.
function rememberPane(paneId, account, tabId) {
    const panes = readState('panes.json', {});
    if (panes[paneId]?.account === account && panes[paneId]?.tab === tabId) return;
    panes[paneId] = { account, tab: tabId };
    writeState('panes.json', panes);
    rmSync(join(stateDir(), vacatedFile(account)), { force: true });
}

// The tab an account's agent last exited from, leaving its shell behind, and
// the tab's label then: { tab, label }. While the label stays as the agent
// left it, a handoff may start an agent there again; a label the user changed
// says the tab is theirs. One file per account, so that no write races
// another.
const VACATED = 'vacated';
const vacatedFile = (account) => `${VACATED}/${account}.json`;
export const markVacated = (account, tab, label) => writeState(vacatedFile(account), { tab, label });
export const vacatedTab = (account) => readState(vacatedFile(account), null);

/** Drop the marks for a tab that closed, in case Herdr hands its id out again. */
export function clearVacated(tabId) {
    let names = [];
    try {
        names = readdirSync(join(stateDir(), VACATED));
    } catch {
        return; // None yet.
    }
    for (const name of names) {
        if (readState(join(VACATED, name), null)?.tab === tabId) rmSync(join(stateDir(), VACATED, name), { force: true });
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
