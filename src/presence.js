// The agent's state as MUC presence. See the vimwiki page "Agent status in MUC
// presence": the multiplexer gives the state (show), the agent the text.
//
//   chat    looking for work: a fresh session (set by the agent's own
//           SessionStart hook, since Herdr can't tell fresh from used)
//   online  idle, has done work this session
//   dnd     working
//   away    waiting on the user

const BY_AGENT_STATUS = {
    working: 'dnd',
    blocked: 'away',
    idle: 'online',
    done: 'online',
};

/**
 * The show for a Herdr agent status, or null to leave presence as it is
 * (unknown, or idle while the agent is still fresh: idle is what a fresh
 * session sits at, and it should keep showing chat until it starts work).
 */
export function showFor(agentStatus, current) {
    const show = BY_AGENT_STATUS[agentStatus] ?? null;
    if (show === 'online' && current === 'chat') return null;
    return show;
}

/** A status post that means the agent waits for the user. */
export function isWaitingOnUser(text) {
    return /^Waiting on user\b/i.test(text ?? '');
}
