// The agent's status: its tab label, its posts in the room, and its presence.
// The agent gives the text; the state (presence show) follows its host.

import * as converse from './converse.js';
import { agentAt, ownAgent, seatAt, tabsOf, type Agent, type SeatedAgent } from './agents.js';
import type { AgentState, Host, View } from './host.js';
import { ownHost, requireHost } from './hosts.js';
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
 * reach neither its host nor the converse configs; else from its seat.
 */
function postingAgent(): Pick<SeatedAgent, 'account' | 'room' | 'fromEnv'> | null {
    if (process.env.KRONIK_SOCKET) {
        const account = process.env.CONVERSE_ACCOUNT;
        return account ? { account, room: process.env.CONVERSE_ROOM ?? null, fromEnv: true } : null;
    }
    return hasSeat() ? ownAgent({ assign: true }) : null;
}

/** Whether this process has a seat in a host. */
function hasSeat(): boolean {
    try {
        return Boolean(ownHost()?.ownKey());
    } catch {
        return false;
    }
}

// What an agent learns of its own tab: { tab, label, account, nick, workspace }.
export const describe = (view: View, agent: Pick<Agent, 'account' | 'nick' | 'ws'> | null): Results['tab'] => ({
    tab: view.id,
    label: view.title,
    account: agent?.account ?? null,
    nick: agent?.nick ?? null,
    workspace: agent?.ws.label ?? null,
});

/**
 * Title this agent's tab "<name>: <label>", through the relay when the agent
 * has its socket. Returns the title the tab got, which in a tab it shares with
 * other agents is their names (see setTitle in host.ts).
 */
export async function renameOwnTab(label: string): Promise<string> {
    composeLabel('', label); // Bad text is refused before anything is asked.
    const result = await viaRelay(
        'rename',
        { label },
        () => {
            const host = requireHost();
            host.ownKey(); // Throws when there is no seat.
            let agent: Agent | null = null;
            try {
                agent = ownAgent({ assign: true });
            } catch (e) {
                // The title is still worth setting without the name.
                warn(`this pane's agent has no name: ${messageOf(e)}`);
            }
            if (agent) return { label: host.setTitle(agent, composeLabel(agent.nick, label)) };
            const newLabel = composeLabel(null, label);
            host.setOwnTitle(newLabel);
            return { label: newLabel };
        },
        { timeout: 10_000 },
    );
    return result.label;
}

/**
 * This agent's tab: { tab, label, account, nick, workspace }, through the
 * relay when the agent has its socket. `account` is null when its seat has
 * none, and with `assign` it gets one: an agent may ask before its host has said
 * that it's there.
 */
export const ownTab = ({ assign = false } = {}): Promise<Results['tab']> =>
    viaRelay(
        'tab',
        {},
        () => {
            const host = requireHost();
            const agent = ownAgent({ assign });
            return describe(host.viewOf(agent?.seat ?? seatAt(host, host.ownKey())), agent);
        },
        { timeout: 10_000 },
    );

/** The titles of the tabs in an area, for `kronik tabs`. */
export const labelsOf = (host: Host, area: string): string[] => host.views(area).map((v) => v.title);

function ownLabels(): string[] {
    const host = requireHost();
    const area = host.ownArea();
    if (area === null) throw new Error(`not in a ${host.title} workspace`);
    return labelsOf(host, area);
}

function ownTabs(): Results['tab_details']['tabs'] {
    const host = requireHost();
    return tabsOf(host, seatAt(host, host.ownKey()));
}

/** The labels of the tabs in this agent's workspace, through the relay when it has its socket. */
export const workspaceTabs = async (): Promise<string[]> => (await viaRelay('tabs', {}, () => ({ tabs: ownLabels() }), { timeout: 10_000 })).tabs;

/**
 * The tabs in this agent's workspace with the agents in each, as `tabsOf` in
 * agents.js gives them, through the relay when it has its socket.
 */
export const workspaceTabDetails = async (): Promise<Results['tab_details']['tabs']> =>
    (await viaRelay('tab_details', {}, () => ({ tabs: ownTabs() }), { timeout: 10_000 })).tabs;

/**
 * `kronik status <message> <label>`: title this tab "<name>: <label>", post
 * <message> to the room, and make it the presence text.
 * The rename comes first and doesn't depend on XMPP, so the tab bar stays
 * right when the room can't be reached.
 */
export async function postStatus(message: string, label: string): Promise<void> {
    console.log(`Renamed tab to "${await renameOwnTab(label)}"`);

    const agent = postingAgent();
    if (!agent) throw new Error("Kronik isn't set up for this workspace or tab, so nothing was posted");
    if (!agent.room) {
        throw new Error(
            agent.fromEnv ? `CONVERSE_ROOM isn't set, so there is no room to post to` : `the account ${agent.account} has no room in its send policy`,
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
    const agent = postingAgent();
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
 * The status bridge, for a host that says what an agent does now: from that to
 * the agent's presence show, keeping its text. Returns the agent, or null.
 */
export function bridgeStatus(host: Host, key: string, state: AgentState | null): SeatedAgent | null {
    const agent = agentAt(host, key);
    if (!agent) return null;
    // No agent left in the seat, or nothing to set for this status: leave
    // XMPP alone, since any converse command but `daemon status` would log a
    // gone agent back in.
    if (!agent.seat.agent) return null;
    if (!showFor(state, null)) return agent;
    // Skip a show the state says is set already, to keep presences to the
    // room few. An agent with only its daemon socket can change its show
    // where the state can't follow, but its next post or state change sets
    // it again.
    const current = readPresence(agent.account).show;
    const show = showFor(state, current);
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

/** Log an account out, so the room stops showing its agent as there. */
export function logOut(account: string): void {
    try {
        converse.stopDaemon(account);
    } catch (e) {
        warn(`could not stop the daemon of ${account}: ${messageOf(e)}`);
    }
    writeState(presenceFile(account), { show: null, text: '' });
}
