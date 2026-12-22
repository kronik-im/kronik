// The agent's status: its tab label, its posts in the room, and its presence.
// The agent gives the text; the state (presence show) follows Herdr.

import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { agentForTab, agentForPane, tabsOf, labelsOf, forgetPane, forgetTab, markVacated, dropVacated } from './agents.js';
import { noteExited, freeTabs, tabOfAccount } from './accounts.js';
import { endRuns } from './runs.js';
import { readState, writeState } from './config.js';
import { composeLabel } from './naming.js';
import { showFor, isWaitingOnUser } from './presence.js';
import { request, unreachable, NoAnswerError, viaRelay } from './relay-socket.js';

const presenceFile = (account) => `presence/${account}.json`;
export const readPresence = (account) => readState(presenceFile(account), { show: null, text: '' });

/**
 * Set the show and record it, for the bridge. The text is left to the daemon,
 * which keeps the one it has: the agent may have set it from where Kronik's
 * state can't be written, so Kronik never writes it back.
 */
function setShow(account, show) {
    converse.setPresence(account, show);
    writeState(presenceFile(account), { ...readPresence(account), show });
}

/** Record an agent's show and text, for the bridge. */
export const recordPresence = (account, show, text) => writeState(presenceFile(account), { show, text });

const warn = (msg) => process.stderr.write(`kronik: ${msg}\n`);

/**
 * This agent's account and room, or null when Kronik doesn't apply. With
 * KRONIK_SOCKET they come from its environment, since a sandboxed agent may
 * reach neither Herdr nor the converse configs; else from its tab.
 */
function ownAgent() {
    if (process.env.KRONIK_SOCKET) {
        const account = process.env.CONVERSE_ACCOUNT;
        return account ? { account, room: process.env.CONVERSE_ROOM, fromEnv: true } : null;
    }
    const tabId = process.env.HERDR_TAB_ID;
    return herdr.inHerdr() && tabId ? agentForTab(tabId, { assign: true }) : null;
}

function herdrTabId() {
    const tabId = process.env.HERDR_TAB_ID;
    if (!herdr.inHerdr() || !tabId) throw new Error('not in a Herdr tab');
    return tabId;
}

// What an agent learns of its own tab: { tab, label, account, nick, workspace }.
export const describe = (tab, agent) => ({
    tab: tab.tab_id,
    label: tab.label,
    account: agent?.account ?? null,
    nick: agent?.nick ?? null,
    workspace: agent?.ws.label ?? null,
});

/**
 * Title this agent's tab "<name>: <label>", through the relay when the agent
 * has its socket. Returns the new title.
 */
export async function renameOwnTab(label) {
    composeLabel('', label); // Bad text is refused before anything is asked.
    const result = await viaRelay(
        'rename',
        { label },
        () => {
            const tab = herdr.getTab(herdrTabId());
            let nick = null;
            try {
                nick = agentForTab(tab.tab_id, { assign: true })?.nick ?? null;
            } catch (e) {
                // The title is still worth setting without the name.
                warn(`this tab's agent has no name: ${e.message}`);
            }
            const newLabel = composeLabel(nick, label);
            herdr.renameTab(tab.tab_id, newLabel);
            return { label: newLabel };
        },
        { timeout: 10_000 },
    );
    return result.label;
}

/**
 * This agent's tab: { tab, label, account, nick, workspace }, through the
 * relay when the agent has its socket. `account` is null when the tab has
 * none, and with `assign` it gets one: an agent may ask before Herdr has said
 * that it's there.
 */
export const ownTab = ({ assign = false } = {}) =>
    viaRelay(
        'tab',
        {},
        () => {
            const tabId = herdrTabId();
            return describe(herdr.getTab(tabId), agentForTab(tabId, { assign }));
        },
        { timeout: 10_000 },
    );

function herdrWorkspaceId() {
    const id = process.env.HERDR_WORKSPACE_ID;
    if (!herdr.inHerdr() || !id) throw new Error('not in a Herdr workspace');
    return id;
}

/** The labels of the tabs in this agent's workspace, through the relay when it has its socket. */
export const workspaceTabs = async () =>
    (await viaRelay('tabs', {}, () => ({ tabs: labelsOf(herdrWorkspaceId()) }), { timeout: 10_000 })).tabs;

/**
 * The tabs in this agent's workspace with the agent in each, as `tabsOf` in
 * agents.js gives them, through the relay when it has its socket. A request of
 * its own, so that a relay too old for it says so.
 */
export const workspaceTabDetails = async () =>
    (
        await viaRelay(
            'tab_details',
            {},
            () => ({ tabs: tabsOf(herdr.getWorkspace(herdrWorkspaceId()), process.env.HERDR_TAB_ID) }),
            { timeout: 10_000 },
        )
    ).tabs;

/**
 * `kronik status <message> <label>`: title this tab "<name>: <label>", post
 * <message> to the room, and make it the presence text.
 * The rename comes first and doesn't depend on XMPP, so the tab bar stays
 * right when the room can't be reached.
 */
export async function postStatus(message, label) {
    console.log(`Renamed tab to "${await renameOwnTab(label)}"`);

    const agent = ownAgent();
    if (!agent) throw new Error("Kronik isn't set up for this workspace or tab, so nothing was posted");
    if (!agent.room) {
        throw new Error(
            agent.fromEnv
                ? `CONVERSE_ROOM isn't set, so there is no room to post to`
                : `the account ${agent.account} has no room in its send policy`,
        );
    }
    // With only the agent's own daemon socket (CONVERSE_SOCKET), the CLI must
    // use the environment's account rather than name one.
    const account = process.env.CONVERSE_SOCKET ? null : agent.account;
    console.log(converse.send(account, agent.room, message).trim());

    const show = isWaitingOnUser(message) ? 'away' : 'dnd';
    try {
        converse.setPresence(account, show, message);
    } catch (e) {
        warn(`the presence was not set: ${e.message}`);
        return;
    }
    await record(agent.account, show, message);
}

/** `kronik fresh`: a new session, looking for work (show chat, no text). */
export async function markFresh() {
    const agent = ownAgent();
    if (!agent) return;
    converse.setPresence(process.env.CONVERSE_SOCKET ? null : agent.account, 'chat', '');
    await record(agent.account, 'chat', '');
}

/**
 * Record the presence the agent just set, for the bridge: through the relay
 * when the agent has its socket (KRONIK_SOCKET), since Kronik's state may be
 * out of reach. The room shows the presence either way, so a failure here is
 * only a warning.
 */
async function record(account, show, text) {
    const socket = process.env.KRONIK_SOCKET;
    if (!socket) {
        try {
            recordPresence(account, show, text);
        } catch {
            // A state dir this agent can't write: the room still has it.
        }
        return;
    }
    try {
        // Short: this runs in hooks, which mustn't hang on a stalled relay.
        const answer = await request(socket, 'presence', { show, text }, { timeout: 5_000 });
        if (!answer.ok) warn(`the relay did not record the presence: ${answer.error?.message}`);
    } catch (e) {
        if (unreachable(e)) {
            // No relay: record it here, where Kronik's state can be written.
            try {
                recordPresence(account, show, text);
                return;
            } catch {
                // Out of reach too.
            }
        }
        warn(
            e instanceof NoAnswerError
                ? `Kronik's relay may not have recorded the presence: ${e.message}`
                : `Kronik's relay can't be reached at ${socket}, so it did not record the presence: ${e.message}`,
        );
    }
}

/**
 * The status bridge, for pane.agent_status_changed: Herdr's agent status to
 * the agent's presence show, keeping its text. Returns the agent, or null.
 */
export function bridgeStatus(paneId, agentStatus) {
    const agent = agentForPane(paneId);
    if (!agent) return null;
    // No agent left in the pane, or nothing to set for this status: leave
    // XMPP alone, since any converse command but `daemon status` would log a
    // gone agent back in.
    if (!agent.pane.agent) return null;
    if (!showFor(agentStatus, null)) return agent;
    // Skip a show the state says is set already, to keep presences to the
    // room few. An agent with only its daemon socket can change its show
    // where the state can't follow, but its next post or state change sets
    // it again.
    const current = readPresence(agent.account).show;
    const show = showFor(agentStatus, current);
    if (show && show !== current) {
        try {
            setShow(agent.account, show);
        } catch (e) {
            // Most often: the account's policy.presence is off.
            warn(`${agent.account}: ${e.message}`);
        }
    }
    return agent;
}

/**
 * An agent's pane or tab closed, or (`exited`) its agent exited and left the
 * pane's shell: log its accounts out, so the room stops showing them as
 * there. When the agent exited, note its tab as one a handoff may use again;
 * when a tab closed, drop such notes for it.
 */
export function agentGone({ paneId, tabId, exited = false }) {
    // First: once its tab is marked vacated, a handoff may start the next run.
    endRuns((run) => (paneId ? run.pane !== paneId : run.tab !== tabId));
    const gone = paneId ? forgetPane(paneId) : forgetTab(tabId);
    // Before the slow logout, or it could undo the start of an agent the user
    // runs there next.
    for (const { tab } of paneId ? gone : []) {
        try {
            noteExited(tab);
        } catch (e) {
            warn(`could not note that the agent in ${tab} exited: ${e.message}`);
        }
    }
    for (const [account, tab] of new Map(gone.map((p) => [p.account, p.tab]))) {
        // Another tab may have the account already, and an agent logged in.
        if ([null, tab].includes(tabOfAccount(account))) logOut(account);
    }
    if (tabId) {
        dropVacated((tab) => tab !== tabId);
        freeTabs((tab) => tab !== tabId);
    }
    if (!exited) return;
    for (const { tab } of gone) {
        try {
            markVacated(tab, herdr.getTab(tab).label);
        } catch {
            // The tab went too.
        }
    }
}

function logOut(account) {
    try {
        converse.stopDaemon(account);
    } catch (e) {
        warn(`could not stop the daemon of ${account}: ${e.message}`);
    }
    writeState(presenceFile(account), { show: null, text: '' });
}
