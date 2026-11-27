// From a Herdr tab to the agent in it: its number, nickname, XMPP account,
// room and owner.

import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { loadConfig, workspaceConfig, readState, writeState } from './config.js';
import { tabNumber, nickFor, accountFor } from './naming.js';

/**
 * The agent for a tab, or null when Kronik doesn't apply: the workspace isn't
 * configured, the tab has no number, or there is no account for it.
 */
export function agentForTab(tabId, { config = loadConfig(), accounts } = {}) {
    const tab = herdr.getTab(tabId);
    const workspace = herdr.getWorkspace(tab.workspace_id);
    const ws = workspaceConfig(config, workspace.label);
    const n = tabNumber(tab.label);
    if (!ws || n === null || n > config.max_tabs) return null;
    const account = accountFor(ws.account_prefix, n);
    const cfg = converse.accountConfig(account, accounts ?? converse.listAccounts());
    if (!cfg) return null;
    return { tab, workspace, ws, n, nick: nickFor(n), account, room: cfg.room, owner: cfg.owner };
}

export function agentForPane(paneId, opts) {
    const pane = herdr.getPane(paneId);
    const agent = agentForTab(pane.tab_id, opts);
    if (agent) rememberPane(paneId, agent.account);
    return agent && { ...agent, pane };
}

/**
 * Every agent tab in the configured workspaces: tabs with a number, an
 * account, and a pane Herdr sees an agent in.
 */
export function allAgents({ config = loadConfig() } = {}) {
    const accounts = converse.listAccounts();
    const names = new Set(accounts.map((a) => a.name));
    const workspaces = herdr.listWorkspaces().filter((w) => workspaceConfig(config, w.label));
    const panes = herdr.listPanes();
    const tabs = herdr.listTabs();
    const out = [];
    for (const workspace of workspaces) {
        const ws = workspaceConfig(config, workspace.label);
        for (const tab of tabs.filter((t) => t.workspace_id === workspace.workspace_id)) {
            const n = tabNumber(tab.label);
            const pane = herdr.agentPane(panes, tab.tab_id);
            if (n === null || n > config.max_tabs || !pane) continue;
            const account = accountFor(ws.account_prefix, n);
            if (!names.has(account)) continue;
            const cfg = converse.accountConfig(account, accounts);
            rememberPane(pane.pane_id, account);
            out.push({ tab, workspace, ws, n, nick: nickFor(n), account, room: cfg.room, owner: cfg.owner, pane });
        }
    }
    return out;
}

// Which account a pane belonged to, for when Herdr reports it closed and can
// no longer say which tab it was in.
function rememberPane(paneId, account) {
    const panes = readState('panes.json', {});
    if (panes[paneId] === account) return;
    panes[paneId] = account;
    writeState('panes.json', panes);
}

export function forgetPane(paneId) {
    const panes = readState('panes.json', {});
    const account = panes[paneId] ?? null;
    if (account) {
        delete panes[paneId];
        writeState('panes.json', panes);
    }
    return account;
}
