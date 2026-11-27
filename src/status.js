// The agent's status: its tab label, its posts in the room, and its presence.
// The agent gives the text; the state (presence show) follows Herdr.

import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { agentForTab, agentForPane, forgetPane, forgetTab } from './agents.js';
import { readState, writeState } from './config.js';
import { composeLabel } from './naming.js';
import { showFor, isWaitingOnUser } from './presence.js';

const presenceFile = (account) => `presence/${account}.json`;
export const readPresence = (account) => readState(presenceFile(account), { show: null, text: '' });

function setPresence(account, show, text) {
    converse.setPresence(account, show, text);
    writeState(presenceFile(account), { show, text });
}

const warn = (msg) => process.stderr.write(`kronik: ${msg}\n`);

/**
 * `kronik status <message> <label>`: rename this tab to <label> (keeping its
 * "N. " prefix), post <message> to the room, and make it the presence text.
 * The rename comes first and doesn't depend on XMPP, so the tab bar stays
 * right when the room can't be reached.
 */
export function postStatus(message, label) {
    const tabId = process.env.HERDR_TAB_ID;
    if (!herdr.inHerdr() || !tabId) throw new Error('not in a Herdr tab');
    const tab = herdr.getTab(tabId);
    const newLabel = composeLabel(tab.label, label);
    herdr.renameTab(tabId, newLabel);
    console.log(`Renamed tab to "${newLabel}"`);

    const agent = agentForTab(tabId);
    if (!agent) throw new Error("Kronik isn't set up for this workspace or tab, so nothing was posted");
    if (!agent.room) throw new Error(`the account ${agent.account} has no room in its send policy`);
    // In a sandbox only the agent's own daemon socket is reachable, so the
    // CLI must use the environment's account rather than name one.
    const account = process.env.CONVERSE_SOCKET ? null : agent.account;
    console.log(converse.send(account, agent.room, message).trim());

    const show = isWaitingOnUser(message) ? 'away' : 'dnd';
    try {
        converse.setPresence(account, show, message);
        writeState(presenceFile(agent.account), { show, text: message });
    } catch (e) {
        warn(`the presence was not set: ${e.message}`);
    }
}

/** `kronik fresh`: a new session, looking for work (show chat, no text). */
export function markFresh() {
    const agent = process.env.HERDR_TAB_ID && agentForTab(process.env.HERDR_TAB_ID);
    if (!agent) return;
    converse.setPresence(process.env.CONVERSE_SOCKET ? null : agent.account, 'chat', '');
    writeState(presenceFile(agent.account), { show: 'chat', text: '' });
}

/**
 * The status bridge, for pane.agent_status_changed: Herdr's agent status to
 * the agent's presence show, keeping its text. Returns the agent, or null.
 */
export function bridgeStatus(paneId, agentStatus) {
    const agent = agentForPane(paneId);
    if (!agent) return null;
    const current = readPresence(agent.account);
    const show = showFor(agentStatus, current.show);
    if (show && show !== current.show) {
        try {
            setPresence(agent.account, show, current.text);
        } catch (e) {
            // Most often: the account's policy.presence is off.
            warn(`${agent.account}: ${e.message}`);
        }
    }
    return agent;
}

/**
 * The agent in a pane, or in any pane of a tab, has gone (the pane or tab
 * closed, or the agent exited): log its account out, so the room stops
 * showing it as there.
 */
export function agentGone({ paneId, tabId }) {
    for (const account of paneId ? forgetPane(paneId) : forgetTab(tabId)) logOut(account);
}

function logOut(account) {
    try {
        converse.stopDaemon(account);
    } catch (e) {
        warn(`could not stop the daemon of ${account}: ${e.message}`);
    }
    writeState(presenceFile(account), { show: null, text: '' });
}
