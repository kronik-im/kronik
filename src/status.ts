// The agent's status: its tab label, its posts in the room, and its presence.
// The agent gives the text; the state (presence show) follows Herdr.

import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { agentForPane, closedPanes, forgetPanes, forgetTitle, freeSplit, labelsOf, markVacated, ownPaneAgent, ownPaneId, panesInUse, tabsOf, type Agent, type PaneAgent } from './agents.js';
import { noteExited, paneOfAccount, panesWithAccounts } from './accounts.js';
import { giveTitle, refreshShared } from './titles.js';
import { endRuns } from './runs.js';
import { readState, writeState } from './config.js';
import { composeLabel } from './naming.js';
import { showFor, isWaitingOnUser, type Show } from './presence.js';
import { messageOf } from './json.js';
import { request, unreachable, NoAnswerError, viaRelay, type Results, type Show as AgentShow } from './relay-socket.js';

interface Presence {
    show: string | null;
    text: string;
}

const presenceFile = (account: string) => `presence/${account}.json`;
export const readPresence = (account: string): Presence => readState<Presence>(presenceFile(account), { show: null, text: '' });

/**
 * Set the show and record it, for the bridge. The text is left to the daemon,
 * which keeps the one it has: the agent may have set it from where Kronik's
 * state can't be written, so Kronik never writes it back.
 */
function setShow(account: string, show: Show): void {
    converse.setPresence(account, show);
    writeState(presenceFile(account), { ...readPresence(account), show });
}

/** Record an agent's show and text, for the bridge. */
export const recordPresence = (account: string, show: string, text: string): void => writeState(presenceFile(account), { show, text });

const warn = (msg: string) => process.stderr.write(`kronik: ${msg}\n`);

/**
 * This agent's account and room, or null when Kronik doesn't apply. With
 * KRONIK_SOCKET they come from its environment, since a sandboxed agent may
 * reach neither Herdr nor the converse configs; else from its pane.
 */
function ownAgent(): Pick<PaneAgent, 'account' | 'room' | 'fromEnv'> | null {
    if (process.env.KRONIK_SOCKET) {
        const account = process.env.CONVERSE_ACCOUNT;
        return account ? { account, room: process.env.CONVERSE_ROOM ?? null, fromEnv: true } : null;
    }
    return herdr.inHerdr() && process.env.HERDR_PANE_ID ? ownPaneAgent({ assign: true }) : null;
}

// What an agent learns of its own tab: { tab, label, account, nick, workspace }.
export const describe = (tab: herdr.Tab, agent: Pick<Agent, 'account' | 'nick' | 'ws'> | null): Results['tab'] => ({
    tab: tab.tab_id,
    label: tab.label,
    account: agent?.account ?? null,
    nick: agent?.nick ?? null,
    workspace: agent?.ws.label ?? null,
});

/**
 * Title this agent's tab "<name>: <label>", through the relay when the agent
 * has its socket. Returns the title the tab got, which in a tab it shares with
 * other agents is their names (see titles.js).
 */
export async function renameOwnTab(label: string): Promise<string> {
    composeLabel('', label); // Bad text is refused before anything is asked.
    const result = await viaRelay(
        'rename',
        { label },
        () => {
            const paneId = ownPaneId();
            let agent: Agent | null = null;
            try {
                agent = ownPaneAgent({ assign: true });
            } catch (e) {
                // The title is still worth setting without the name.
                warn(`this pane's agent has no name: ${messageOf(e)}`);
            }
            if (agent) return { label: giveTitle(agent, composeLabel(agent.nick, label)) };
            const newLabel = composeLabel(null, label);
            herdr.renameTab(herdr.getPane(paneId).tab_id, newLabel);
            return { label: newLabel };
        },
        { timeout: 10_000 },
    );
    return result.label;
}

/**
 * This agent's tab: { tab, label, account, nick, workspace }, through the
 * relay when the agent has its socket. `account` is null when its pane has
 * none, and with `assign` it gets one: an agent may ask before Herdr has said
 * that it's there.
 */
export const ownTab = ({ assign = false } = {}): Promise<Results['tab']> =>
    viaRelay(
        'tab',
        {},
        () => {
            const agent = ownPaneAgent({ assign });
            return describe(agent?.tab ?? herdr.getTab(herdr.getPane(ownPaneId()).tab_id), agent);
        },
        { timeout: 10_000 },
    );

function herdrWorkspaceId(): string {
    const id = herdr.ownWorkspaceId();
    if (!id) throw new Error('not in a Herdr workspace');
    return id;
}

/** The labels of the tabs in this agent's workspace, through the relay when it has its socket. */
export const workspaceTabs = async (): Promise<string[]> =>
    (await viaRelay('tabs', {}, () => ({ tabs: labelsOf(herdrWorkspaceId()) }), { timeout: 10_000 })).tabs;

/**
 * The tabs in this agent's workspace with the agents in each, as `tabsOf` in
 * agents.js gives them, through the relay when it has its socket.
 */
export const workspaceTabDetails = async (): Promise<Results['tab_details']['tabs']> =>
    (
        await viaRelay(
            'tab_details',
            {},
            () => ({ tabs: tabsOf(herdr.getWorkspace(herdrWorkspaceId()), herdr.getPane(ownPaneId())) }),
            { timeout: 10_000 },
        )
    ).tabs;

/**
 * `kronik status <message> <label>`: title this tab "<name>: <label>", post
 * <message> to the room, and make it the presence text.
 * The rename comes first and doesn't depend on XMPP, so the tab bar stays
 * right when the room can't be reached.
 */
export async function postStatus(message: string, label: string): Promise<void> {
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
        warn(`the presence was not set: ${messageOf(e)}`);
        return;
    }
    await record(agent.account, show, message);
}

/** `kronik fresh`: a new session, looking for work (show chat, no text). */
export async function markFresh(): Promise<void> {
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
async function record(account: string, show: AgentShow, text: string): Promise<void> {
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
        if (!answer.ok) warn(`the relay did not record the presence: ${answer.error.message}`);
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
                ? `Kronik's relay may not have recorded the presence: ${messageOf(e)}`
                : `Kronik's relay can't be reached at ${socket}, so it did not record the presence: ${messageOf(e)}`,
        );
    }
}

/**
 * The status bridge, for pane.agent_status_changed: Herdr's agent status to
 * the agent's presence show, keeping its text. Returns the agent, or null.
 */
export function bridgeStatus(paneId: string, agentStatus: string | null | undefined): PaneAgent | null {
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
            warn(`${agent.account}: ${messageOf(e)}`);
        }
    }
    return agent;
}

/**
 * An agent's pane or tab closed, or (`exited`) its agent exited and left the
 * pane's shell: log its account out, so the room stops showing it as there.
 * When the agent exited, its pane keeps its name, and is noted as one a
 * handoff may use again; when it closed, all that is kept of it goes.
 */
export function agentGone({ paneId, tabId, exited = false }: { paneId?: string; tabId?: string; exited?: boolean }): void {
    // Herdr sends no pane.closed for the panes of a tab that closed, and
    // nothing at all for some.
    let closed = new Set<string>();
    try {
        closed = closedPanes(tabId);
    } catch (e) {
        if (!paneId) throw e;
        warn(`could not look for other panes that closed: ${messageOf(e)}`);
    }
    const gone = new Set(paneId ? [paneId, ...closed] : closed);
    // First: once its pane is marked vacated, a handoff may start the next run.
    endRuns((run) => !gone.has(run.pane));
    // Also one that is marked as exited already: that may be an earlier agent's
    // exit, or a failed handoff's, which logs nothing out.
    const left = panesWithAccounts().filter(([id]) => gone.has(id));
    if (exited && paneId) {
        // Before the slow logout, or it could undo the start of an agent the
        // user runs there next.
        try {
            forgetTitle(paneId);
            noteExited(paneId);
        } catch (e) {
            warn(`could not note that the agent in ${paneId} exited: ${messageOf(e)}`);
        }
    }
    try {
        refreshShared();
    } catch (e) {
        warn(`could not update the titles of shared tabs: ${messageOf(e)}`);
    }
    for (const [id, { account }] of left) {
        // Another pane may have the account already, and an agent logged in.
        if ([null, id].includes(paneOfAccount(account))) logOut(account);
    }
    forgetPanes(exited ? closed : gone);
    if (!exited || !paneId) return;
    try {
        freeSplit(paneId);
    } catch (e) {
        warn(`could not note that --split may use ${paneId} again: ${messageOf(e)}`);
    }
    try {
        const tab = herdr.getTab(herdr.getPane(paneId).tab_id);
        // Not while another agent runs in the tab: that one is the user's to
        // look at, and its title no sign that the tab is free.
        markVacated(paneId, panesInUse(tab).some((p) => p.pane_id !== paneId) ? undefined : tab.label);
    } catch {
        // The pane went too.
    }
}

function logOut(account: string): void {
    try {
        converse.stopDaemon(account);
    } catch (e) {
        warn(`could not stop the daemon of ${account}: ${messageOf(e)}`);
    }
    writeState(presenceFile(account), { show: null, text: '' });
}
