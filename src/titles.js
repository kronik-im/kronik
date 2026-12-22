// The titles of tabs. One agent's tab says what it works on ("bender:
// PROJ-175"); a tab that several agents share says only who they are
// ("bender + gizmo"), until one is left and its own title is back.
//
// Kept for that: the title each agent last gave its tab, labels/<pane id>.json,
// whether or not the tab shows it, and the names Kronik put on a shared tab,
// shared-titles/<tab id>.json. A title that is neither is the user's, and only
// an agent that asks for a title (`kronik rename`) replaces it.

import * as herdr from './herdr.js';
import { withLock } from './accounts.js';
import { agentsIn, titleOf, LABELS } from './agents.js';
import { loadConfig, workspaceConfig, readState, writeState, recordFile, readRecords, removeRecord } from './config.js';

const SHARED = 'shared-titles';

const namesOf = (agents) => agents.map((a) => a.nick).join(' + ');

/** Note the title an agent has given its tab. Whether that worked. */
export function noteTitle(paneId, title) {
    try {
        writeState(recordFile(LABELS, paneId), title);
        return true;
    } catch {
        return false; // A state dir this agent can't write: the tab still gets the title.
    }
}

/** Put the agents' names on a tab. The record comes last, so that a failed rename leaves none. */
function share(tab, names) {
    if (tab.label !== names) herdr.renameTab(tab.tab_id, names);
    if (readState(recordFile(SHARED, tab.tab_id), null) !== names) writeState(recordFile(SHARED, tab.tab_id), names);
    return names;
}

/** An agent ({ tab, pane, ws, nick }) gives its tab a title. Returns the one the tab gets. */
export function giveTitle(agent, title) {
    if (noteTitle(agent.pane.pane_id, title)) return withLock(() => titleNow(agent, title));
    herdr.renameTab(agent.tab.tab_id, title);
    return title;
}

/** Call it with the lock, or a refresh meanwhile would take the new title for the user's. */
function titleNow({ tab, pane, ws, nick }, title) {
    const order = herdr.listPanes(tab.workspace_id).map((p) => p.pane_id);
    // It is there itself, though Herdr may not show it yet.
    const others = agentsIn(tab, ws).filter((a) => a.pane.pane_id !== pane.pane_id);
    const all = [...others, { pane, nick }].sort((a, b) => order.indexOf(a.pane.pane_id) - order.indexOf(b.pane.pane_id));
    // Whatever the label was when the agent was looked up.
    if (others.length) return share({ ...tab, label: null }, namesOf(all));
    herdr.renameTab(tab.tab_id, title);
    removeRecord(SHARED, tab.tab_id);
    return title;
}

/** Bring a tab's title in line with the agents in it, unless the user chose it. */
export const refreshTitle = (tabId) => withLock(() => refresh(tabId));

function refresh(tabId) {
    const shared = readState(recordFile(SHARED, tabId), null);
    const tabs = herdr.listTabs();
    if (!tabs.length) return; // Herdr may not have restored them.
    const tab = tabs.find((t) => t.tab_id === tabId);
    const ws = tab && workspaceConfig(loadConfig(), herdr.getWorkspace(tab.workspace_id));
    if (!ws || (shared !== null && tab.label !== shared)) return removeRecord(SHARED, tabId);
    const agents = agentsIn(tab, ws);
    if (agents.length > 1) {
        // From before Kronik kept these: the title says whose it is.
        const older = agents.find((a) => !titleOf(a.pane.pane_id, a.nick) && `${tab.label}: `.startsWith(`${a.nick}: `));
        if (older) noteTitle(older.pane.pane_id, tab.label);
        const own = herdr.listPanes(tab.workspace_id).filter((p) => p.tab_id === tabId);
        if (shared !== null || own.some((p) => readState(recordFile(LABELS, p.pane_id), null) === tab.label)) share(tab, namesOf(agents));
    } else if (agents.length && shared !== null) {
        const [{ pane, nick }] = agents;
        herdr.renameTab(tabId, titleOf(pane.pane_id, nick) ?? nick);
        removeRecord(SHARED, tabId);
    }
}

/** The same for every shared tab, after an agent has gone from one. */
export function refreshShared() {
    for (const [tabId] of readRecords(SHARED)) refreshTitle(tabId);
}
