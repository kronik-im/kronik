// Which incoming messages the relay types into an agent's pane. Pure, no I/O.
// See the vimwiki page "Kronik Herdr plugin", "Relaying room messages into
// panes". Relayed are:
//
//   1. messages that name the agent (nick prefix or mention)
//   2. replies to the agent's own messages
//   3. status posts from agents it handed work to
//   4. direct messages from the user's JID
//   5. every message in a breakout room the agent is in (see breakout.js)
//
// and only from room members and the user's JID. Everything else stays in the
// room, and so does what was posted there before the agent started.

const MEMBER_AFFILIATIONS = new Set(['member', 'admin', 'owner']);

const bare = (jid) => (jid ?? '').split('/')[0].toLowerCase();
const resource = (jid) => {
    const i = (jid ?? '').indexOf('/');
    return i < 0 ? '' : jid.slice(i + 1);
};
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Does the text name nick as a whole word ("bender" but not "benders")? */
export function namesNick(body, nick) {
    return new RegExp(`(^|[^\\w-])@?${escape(nick)}(?![\\w-])`, 'i').test(body ?? '');
}

/**
 * What the message is before its sender is looked up: 'dm' for one from the
 * user, which needs no lookup, 'room' for one to judge by the room's
 * occupants, or null for one that isn't relayed whoever sent it.
 */
export function candidate(msg, ctx) {
    if (!msg || msg.direction !== 'incoming' || msg.retracted) return null;
    const owner = bare(ctx.owner);
    if (!isBreakout(msg, ctx) && bare(msg.conversation) !== bare(ctx.room)) {
        // A direct message: only the user's.
        return owner && bare(msg.from) === owner ? 'dm' : null;
    }
    // Meant for an earlier agent, whose name and account this one has now.
    if (ctx.since && Date.parse(msg.time) < ctx.since) return null;
    const nick = senderNick(msg);
    return nick && nick !== ctx.nick ? 'room' : null;
}

// Why a room message is for the agent, whoever sent it.
function addressed(msg, ctx) {
    // A breakout room holds only the agents talking there, and the user.
    if (isBreakout(msg, ctx)) return 'breakout';
    if (namesNick(msg.body, ctx.nick)) return 'named';
    if (msg.reply_to && ctx.ownIds?.has(msg.reply_to)) return 'reply';
    return null;
}

/**
 * Whether a message is kept from the agent only because its sender isn't in
 * the room any more. Their nickname alone doesn't say who they were: someone
 * else may have had it since it was last seen, and the message doesn't say.
 */
export const senderGone = (msg, ctx) =>
    candidate(msg, ctx) === 'room' &&
    !ctx.occupants?.has(senderNick(msg)) &&
    Boolean(addressed(msg, ctx) || ctx.delegates?.size);

// Whose messages may be relayed: a member's, and the user's.
const trusted = (occupant, ctx) =>
    MEMBER_AFFILIATIONS.has(occupant?.affiliation) || Boolean(ctx.owner && occupant && bare(occupant.jid) === bare(ctx.owner));

/**
 * The occupant who sent a message that is kept from the agent only because
 * they aren't a member of the room, or null.
 */
export function senderNoMember(msg, ctx) {
    if (candidate(msg, ctx) !== 'room') return null;
    const occupant = ctx.occupants?.get(senderNick(msg));
    return occupant && !trusted(occupant, ctx) && addressed(msg, ctx) ? occupant : null;
}

/**
 * Why a message is relayed to the agent, or null if it isn't.
 *
 * ctx:
 *   nick        the agent's name, its room nickname (bender)
 *   room        the workspace room's JID
 *   owner       the user's bare JID
 *   occupants   Map of nick to { jid, affiliation } for the room
 *   ownIds      Set of the ids of the agent's own messages
 *   delegates   Set of the bare JIDs of agents this one handed work to
 *   since       when the agent started, in ms, or null when not known
 *   breakouts   Set of the JIDs of the breakout rooms the agent is in
 *
 * In a breakout room, `occupants` are that room's.
 */
export function relayReason(msg, ctx) {
    const kind = candidate(msg, ctx);
    if (kind !== 'room') return kind;
    const occupant = ctx.occupants?.get(senderNick(msg));
    if (!trusted(occupant, ctx)) return null;
    return addressed(msg, ctx) ?? (ctx.delegates?.has(bare(occupant.jid)) ? 'delegate' : null);
}

const senderNick = (msg) => msg.nick ?? resource(msg.from);

const isBreakout = (msg, ctx) => Boolean(ctx.breakouts?.has(bare(msg.conversation)));

/** The text typed into the pane: a marker saying where it came from, then the body. */
export function formatForPane(msg, ctx) {
    const body = (msg.body ?? '').replace(/\s*\n\s*/g, ' ').trim();
    if (isBreakout(msg, ctx)) {
        return `[breakout ${bare(msg.conversation)} ${msg.nick ?? resource(msg.from)} ${msg.id}]: ${body}`;
    }
    if (bare(msg.conversation) !== bare(ctx.room)) {
        const who = bare(msg.from).split('@')[0];
        return `[dm ${who} ${msg.id}]: ${body}`;
    }
    return `[room ${msg.nick ?? resource(msg.from)} ${msg.id}]: ${body}`;
}
