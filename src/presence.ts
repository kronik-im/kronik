// The agent's state as MUC presence. See the vimwiki page "Agent status in MUC
// presence": the multiplexer gives the state (show), the agent the text.
//
//   chat    looking for work: a fresh session (set by the agent's own
//           SessionStart hook, since a host can't tell fresh from used)
//   online  idle, has done work this session
//   dnd     working
//   away    waiting on the user

import type { AgentState } from './host.js';

/** What presence shows, in XMPP's own words. */
export type Show = 'chat' | 'online' | 'dnd' | 'away';

const BY_STATE: Partial<Record<AgentState, Show>> = {
    working: 'dnd',
    blocked: 'away',
    idle: 'online',
    done: 'online',
};

/**
 * The show for what an agent does, or null to leave presence as it is
 * (unknown, or idle while the agent is still fresh: idle is what a fresh
 * session sits at, and it should keep showing chat until it starts work).
 */
export function showFor(state: AgentState | null | undefined, current?: string | null): Show | null {
    const show = (state && BY_STATE[state]) ?? null;
    if (show === 'online' && current === 'chat') return null;
    return show;
}

/** A status post that means the agent waits for the user. */
export function isWaitingOnUser(text: string | null | undefined): boolean {
    return /^Waiting on user\b/i.test(text ?? '');
}
