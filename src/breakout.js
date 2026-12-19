// Breakout rooms: a room of their own for an agent and an agent it handed
// work to, such as a reviewer, so that their back-and-forth stays out of the
// workspace room, where every post reaches every agent and the user.
//
// The asking agent's account owns the room, and the other agent and the user
// are its members. Each agent's converse config must let it into the room:
// "policy.rooms" lists "<room>-*@<service>" beside the workspace room. Kronik
// keeps a file for each room it opened, breakouts/<jid>.json, and closes one
// once either of its agents has gone.

import * as converse from './converse.js';
import { readState, writeState, recordFile, readRecords, removeRecordIfSame } from './config.js';
import { runSince } from './runs.js';

const DIR = 'breakouts';
// An agent that was just handed work isn't running yet: leave its room alone
// for a while, rather than close it before the agent starts.
export const GRACE_MS = 5 * 60_000;

/** The JID of the breakout room for two agents of a workspace room. */
export function breakoutRoom(room, askerNick, nick) {
    const at = room.lastIndexOf('@');
    return `${room.slice(0, at)}-${askerNick}-${nick}@${room.slice(at + 1)}`.toLowerCase();
}

/**
 * Open the breakout room for `asker` ({ account, nick }) and the agent it
 * hands work to ({ account, nick, jid }), with the user (`owner`) as a member
 * too, invited so their client offers to join it. Both agents are in it when
 * this returns. Returns { jid, inviteError }: an invite that failed leaves
 * the room working, so it doesn't fail the rest.
 */
export async function openBreakout({ room, asker, agent, owner, about, now = Date.now() }) {
    const jid = breakoutRoom(room, asker.nick, agent.nick);
    // Noted first, so that the relay doesn't close a room of an earlier handoff
    // while this one takes it over, and closes this one if the join fails.
    const file = recordFile(DIR, jid);
    const earlier = readState(file, null);
    const record = { owner: asker.account, members: [agent.account], at: now };
    writeState(file, record);
    try {
        converse.createRoom(asker.account, jid, { nick: asker.nick, members: [agent.jid, owner].filter(Boolean) });
    } catch (e) {
        if (earlier) {
            writeState(file, earlier); // The relay closes that room.
        } else if (e.status !== undefined) {
            // Converse may have made the room and failed on its members, and
            // a room without them would refuse every later handoff's agent.
            try {
                converse.destroyRoom(asker.account, jid, 'It could not be set up');
            } catch {
                // There was no room, or converse refuses this too.
            }
            removeRecordIfSame(DIR, jid, record);
        }
        // Without a status converse was cut off and may yet make the room: the
        // record stays, for the relay to close it.
        throw e;
    }
    await converse.joinRoom(agent.account, jid, agent.nick);
    let inviteError = null;
    if (owner) {
        try {
            converse.inviteToRoom(asker.account, jid, owner, `${asker.nick} and ${agent.nick}${about ? ` on ${about}` : ''}`);
        } catch (e) {
            inviteError = e.message;
        }
    }
    return { jid, inviteError };
}

const openRooms = () => readRecords(DIR).filter(([, b]) => b);

/** The breakout rooms an account is in. */
export function breakoutsOf(account) {
    return new Set(
        openRooms()
            .filter(([, b]) => b.owner === account || b.members.includes(account))
            .map(([jid]) => jid),
    );
}

/**
 * Close the breakout rooms that have lost an agent: `live` is the set of the
 * accounts whose agents are running. The members leave and the owner destroys
 * the room. A room that couldn't be destroyed is tried again next time. The
 * accounts whose agents have gone are then logged out again, since those calls
 * start their daemons.
 */
export function closeBreakouts(live, { now = Date.now(), log = () => {} } = {}) {
    for (const [jid, b] of openRooms()) {
        if (now - b.at < GRACE_MS || [b.owner, ...b.members].every((a) => live.has(a))) continue;
        // Each converse call takes a while, and a handoff may have opened this
        // room again meanwhile, for the next agent in that tab.
        const reopened = () => readState(recordFile(DIR, jid), null)?.at !== b.at;
        if (reopened()) continue;
        for (const member of b.members) {
            try {
                converse.leaveRoom(member, jid);
            } catch {
                // Not in it, or its daemon is down: the room goes anyway.
            }
        }
        if (reopened()) continue;
        try {
            converse.destroyRoom(b.owner, jid, 'Its agents are done');
        } catch (e) {
            // Exit 3: the room is gone already.
            if (e.status !== 3) {
                log(`${b.owner}: couldn't close the breakout room ${jid}: ${e.message}`);
                continue;
            }
        }
        log(`${b.owner}: closed the breakout room ${jid}`);
        removeRecordIfSame(DIR, jid, b);
        for (const account of [b.owner, ...b.members]) {
            // A handoff may be starting the account's next agent.
            if (live.has(account) || runSince(account) !== null || breakoutsOf(account).size) continue;
            try {
                converse.stopDaemon(account);
            } catch (e) {
                log(`${account}: couldn't log out: ${e.message}`);
            }
        }
    }
}
