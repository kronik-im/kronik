// Breakout rooms: a room of their own for an agent and an agent it handed
// work to, such as a reviewer, so that their back-and-forth stays out of the
// workspace room, where every post reaches every agent and the user.
//
// The asking agent's account owns the room, and the other agent and the user
// are its members. Each agent's converse config must let it into the room:
// "policy.rooms" lists "<room>-*@<service>" beside the workspace room. Kronik
// keeps a file for each room it opened, breakouts/<jid>.json, and closes one
// once either of its agents has gone.

import { activity } from './activity.js';
import * as converse from './converse.js';
import { readState, writeState, recordFile, readRecords, removeRecordIfSame } from './config.js';
import { runSince } from './runs.js';

const DIR = 'breakouts';
// An agent that was just handed work isn't running yet: leave its room alone
// for a while, rather than close it before the agent starts.
export const GRACE_MS = 5 * 60_000;
// How many names to try for a new room.
const TRIES = 3;

class RoomExists extends Error {}

/**
 * A JID for a breakout room for two agents of a workspace room, a random one
 * each time. Once a room is destroyed, a client that rejoins it makes it
 * again, owned by its user and open to anyone, so a room that exists is never
 * used: openNewBreakout tries another name.
 */
export function breakoutRoom(room, askerNick, nick) {
    const at = room.lastIndexOf('@');
    return `${room.slice(0, at)}-${askerNick}-${nick}-${activity()}@${room.slice(at + 1)}`.toLowerCase();
}

/**
 * Open a breakout room beside the workspace room `room`, as openBreakout does,
 * under a name that is free. `newName` gives a JID to try. Returns
 * { jid, inviteError }.
 */
export async function openNewBreakout({
    room,
    newName = () => breakoutRoom(room, opts.asker.nick, opts.agent.nick),
    ...opts
}) {
    for (let left = TRIES - 1; ; left--) {
        const jid = newName();
        try {
            return { jid, ...(await openBreakout({ ...opts, jid })) };
        } catch (e) {
            if (!(e instanceof RoomExists) || !left) throw new Error(`${jid}: ${e.message}`, { cause: e });
        }
    }
}

/**
 * Open the breakout room `jid` for `asker` ({ account, nick }) and the agent
 * it hands work to ({ account, nick, jid }), with the user (`owner`) as a
 * member too, invited so their client offers to join it. Both agents are in it
 * when this returns. Returns { inviteError }: an invite that failed leaves the
 * room working, so it doesn't fail the rest. Throws if the room exists already.
 */
export async function openBreakout({ jid, asker, agent, owner, about, now = Date.now() }) {
    // The relay still has to close that one, and goes by its record.
    if (readState(recordFile(DIR, jid), null)) throw new RoomExists('an earlier breakout room has that name');
    // Noted first, so that the relay closes the room if the join fails.
    const record = { owner: asker.account, members: [agent.account], at: now };
    writeState(recordFile(DIR, jid), record);
    let made;
    try {
        made = converse.createRoom(asker.account, jid, { nick: asker.nick, members: [agent.jid, owner].filter(Boolean) });
    } catch (e) {
        // Without a status converse was cut off and may yet make the room: the
        // record stays, for the relay to close it.
        if (e.status !== undefined) {
            // Converse may have made the room and failed on its members.
            let gone = true;
            try {
                converse.destroyRoom(asker.account, jid, 'It could not be set up');
            } catch (failed) {
                // Exit 3: there is no room. Else there may be, and the relay
                // tries again: nothing else would find a room of this name.
                gone = failed.status === 3;
            }
            if (gone) removeRecordIfSame(DIR, jid, record);
        }
        throw e;
    }
    if (!made.created) {
        // Whoever made it may not have made the agents members, and the relay
        // would drop what they write there.
        removeRecordIfSame(DIR, jid, record);
        throw new RoomExists('it exists already, and Kronik did not set it up');
    }
    // The agent is a new one, so rooms its account was in were an earlier
    // agent's. The relay can't tell, since the account is live.
    for (const [old, b] of roomsWith(agent.account)) {
        if (old !== jid) writeState(recordFile(DIR, old), { ...b, over: true });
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
    return { inviteError };
}

const openRooms = () => readRecords(DIR).filter(([, b]) => b);

const roomsWith = (account) => openRooms().filter(([, b]) => b.owner === account || b.members.includes(account));

/** The breakout rooms an account's agent is in, without those of an earlier agent that had the account. */
export const breakoutsOf = (account) => new Set(roomsWith(account).filter(([, b]) => !b.over).map(([jid]) => jid));

/**
 * Close the breakout rooms that have lost an agent: `live` is the set of the
 * accounts whose agents are running. Rooms marked as over are closed too: a
 * handoff gave the account of one of their agents to a new agent. The members
 * leave and the owner destroys the room. A room that couldn't be destroyed is tried again next time. The
 * accounts whose agents have gone are then logged out again, since those calls
 * start their daemons.
 */
export function closeBreakouts(live, { now = Date.now(), log = () => {} } = {}) {
    for (const [jid, b] of openRooms()) {
        if (!b.over && (now - b.at < GRACE_MS || [b.owner, ...b.members].every((a) => live.has(a)))) continue;
        for (const member of b.members) {
            try {
                converse.leaveRoom(member, jid);
            } catch {
                // Not in it, or its daemon is down: the room goes anyway.
            }
        }
        let done = 'closed the breakout room';
        try {
            converse.destroyRoom(b.owner, jid, 'Its agents are done');
        } catch (e) {
            // Exit 3: the room is gone already. Exit 10: the account doesn't
            // own it, so somebody made it again, and trying again won't help.
            if (e.status === 10) {
                done = "left, since it isn't its owner, the breakout room";
                try {
                    converse.leaveRoom(b.owner, jid);
                } catch {
                    // Not in it.
                }
            } else if (e.status !== 3) {
                log(`${b.owner}: couldn't close the breakout room ${jid}: ${e.message}`);
                continue;
            }
        }
        log(`${b.owner}: ${done} ${jid}`);
        removeRecordIfSame(DIR, jid, b);
        for (const account of [b.owner, ...b.members]) {
            // A handoff may be starting the account's next agent.
            if (live.has(account) || runSince(account) !== null || roomsWith(account).length) continue;
            try {
                converse.stopDaemon(account);
            } catch (e) {
                log(`${account}: couldn't log out: ${e.message}`);
            }
        }
    }
}
