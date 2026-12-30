// Breakout rooms: a room of their own for an agent and an agent it handed
// work to, such as a reviewer, so that their back-and-forth stays out of the
// workspace room, where every post reaches every agent and the user.
//
// The asking agent's account owns the room, and the other agent and the user
// are its members. Each agent's converse config must let it into the room:
// "policy.rooms" lists "<room>-*@<service>" beside the workspace room. Kronik
// keeps a file for each room it opened, breakouts/<jid>.json, and closes one
// once either of its agents has gone. The conversation is exported first, to
// exports/<jid>-<date>.md in Kronik's state dir.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { activity } from './activity.js';
import * as converse from './converse.js';
import { CommandError } from './exec.js';
import { messageOf } from './json.js';
import { readState, writeState, recordFile, readRecords, removeRecordIfSame, stateDir } from './config.js';
import { runsOutside } from './accounts.js';
import { runSince } from './runs.js';

const DIR = 'breakouts';
const EXPORTS = 'exports';
// An agent that was just handed work isn't running yet: leave its room alone
// for a while, rather than close it before the agent starts.
export const GRACE_MS = 5 * 60_000;
// How many names to try for a new room.
const TRIES = 3;

/** What is kept of a room Kronik opened. */
interface Breakout {
    /** The accounts of its agents: the one that asked, and those it handed work to. */
    owner: string;
    members: string[];
    /** When it was opened, in ms. */
    at: number;
    /** One of the accounts is a later agent's now. */
    over?: boolean;
}

interface Party {
    account: string;
    nick: string;
}

interface OpenOptions {
    jid: string;
    asker: Party;
    agent: Party & { jid: string };
    /** The user's JID. */
    owner?: string | null;
    /** The task's reference, for the invite. */
    about?: string;
    now?: number;
}

/** `inviteError` is why the user couldn't be invited, if so. */
interface Opened {
    inviteError: string | null;
}

class RoomExists extends Error {}

/**
 * A JID for a breakout room for two agents of a workspace room, a random one
 * each time. Once a room is destroyed, a client that rejoins it makes it
 * again, owned by its user and open to anyone, so a room that exists is never
 * used: openNewBreakout tries another name.
 */
export function breakoutRoom(room: string, askerNick: string, nick: string): string {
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
}: Omit<OpenOptions, 'jid'> & { room: string; newName?: () => string }): Promise<Opened & { jid: string }> {
    for (let left = TRIES - 1; ; left--) {
        const jid = newName();
        try {
            return { jid, ...(await openBreakout({ ...opts, jid })) };
        } catch (e) {
            if (!(e instanceof RoomExists) || !left) throw new Error(`${jid}: ${messageOf(e)}`, { cause: e });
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
export async function openBreakout({ jid, asker, agent, owner, about, now = Date.now() }: OpenOptions): Promise<Opened> {
    // The relay still has to close that one, and goes by its record.
    if (readState(recordFile(DIR, jid), null)) throw new RoomExists('an earlier breakout room has that name');
    // Noted first, so that the relay closes the room if the join fails.
    const record: Breakout = { owner: asker.account, members: [agent.account], at: now };
    writeState(recordFile(DIR, jid), record);
    let made;
    try {
        made = converse.createRoom(asker.account, jid, { nick: asker.nick, members: [agent.jid, owner].filter((j): j is string => Boolean(j)) });
    } catch (e) {
        // Without a status converse was cut off and may yet make the room: the
        // record stays, for the relay to close it.
        if (e instanceof CommandError) {
            // Converse may have made the room and failed on its members.
            let gone = true;
            try {
                converse.destroyRoom(asker.account, jid, 'It could not be set up');
            } catch (failed) {
                // Exit 3: there is no room. Else there may be, and the relay
                // tries again: nothing else would find a room of this name.
                gone = failed instanceof CommandError && failed.status === 3;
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
    let inviteError: string | null = null;
    if (owner) {
        try {
            converse.inviteToRoom(asker.account, jid, owner, `${asker.nick} and ${agent.nick}${about ? ` on ${about}` : ''}`);
        } catch (e) {
            inviteError = messageOf(e);
        }
    }
    return { inviteError };
}

const openRooms = () => readRecords<Breakout>(DIR).filter((r): r is [string, Breakout] => Boolean(r[1]));

const roomsWith = (account: string) => openRooms().filter(([, b]) => b.owner === account || b.members.includes(account));

/** The breakout rooms an account's agent is in, without those of an earlier agent that had the account. */
export const breakoutsOf = (account: string): Set<string> =>
    new Set(
        roomsWith(account)
            .filter(([, b]) => !b.over)
            .map(([jid]) => jid),
    );

/** Where a room's conversation is exported to. The date is when it was opened, so another try writes the same file. */
const exportFile = (jid: string, { at }: Breakout): string =>
    join(stateDir(), EXPORTS, `${encodeURIComponent(jid).replace('%40', '@')}-${new Date(at).toISOString().slice(0, 10)}.md`);

// Why a room that somebody else made turns the owner away: it isn't a member, is
// banned, or lacks the password.
const KEPT_OUT = ['registration-required', 'forbidden', 'not-authorized'];

/**
 * Export a room's conversation, as its owner. Returns what became of it, for
 * the log, or null when there is nothing of ours to export: the room is gone,
 * or somebody made it again and keeps the owner out. Throws when it failed, and
 * the room must be left for another try.
 */
async function exportBreakout(jid: string, b: Breakout): Promise<string | null> {
    // For a room its account isn't in, converse would look in the account's own
    // archive, and find nothing though the room is there.
    try {
        await converse.rejoinRoom(b.owner, jid);
    } catch (e) {
        if (['item-not-found', ...KEPT_OUT].includes(converse.conditionOf(e) ?? '')) return null;
        // Exit 3 without a condition: the room's service can't be reached, so
        // the room may well be there, or the account itself is gone.
        if (e instanceof CommandError && e.status === 3 && !converse.listAccounts().some((a) => a.name === b.owner)) return null;
        throw e;
    }
    const file = exportFile(jid, b);
    // What was said there is for the user only.
    mkdirSync(join(stateDir(), EXPORTS), { recursive: true, mode: 0o700 });
    const incomplete = await converse.exportRoom(b.owner, jid, file);
    return incomplete === null
        ? `exported the breakout room ${jid} to ${file}`
        : `the export of the breakout room ${jid} to ${file} is incomplete: ${incomplete}`;
}

/**
 * Close the breakout rooms that have lost an agent: `live` is the set of the
 * accounts whose agents are running, asked again as it changes, since an export
 * can take minutes. Don't call this again before it is done. Rooms marked as over are closed too: a
 * handoff gave the account of one of their agents to a new agent. The owner
 * exports the conversation, the members leave, and the owner destroys the room.
 * A room that couldn't be exported or destroyed is tried again next time. The
 * accounts whose agents have gone are then logged out again, since those calls
 * start their daemons.
 */
export async function closeBreakouts(
    live: Pick<ReadonlySet<string>, 'has'>,
    { now = Date.now(), log = () => {} }: { now?: number; log?: (text: string) => void } = {},
): Promise<void> {
    const inUse = (b: Breakout) => !b.over && (now - b.at < GRACE_MS || [b.owner, ...b.members].every((a) => live.has(a)));
    for (const [jid, b] of openRooms()) {
        if (inUse(b)) continue;
        try {
            const exported = await exportBreakout(jid, b);
            if (exported) log(`${b.owner}: ${exported}`);
        } catch (e) {
            log(`${b.owner}: couldn't export the breakout room ${jid}, so it stays open: ${messageOf(e)}`);
            continue;
        }
        if (inUse(b)) continue; // Its agents came back during the export.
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
            const status = e instanceof CommandError ? e.status : undefined;
            if (status === 10) {
                done = "left, since it isn't its owner, the breakout room";
                try {
                    converse.leaveRoom(b.owner, jid);
                } catch {
                    // Not in it.
                }
            } else if (status !== 3) {
                log(`${b.owner}: couldn't close the breakout room ${jid}: ${messageOf(e)}`);
                continue;
            }
        }
        log(`${b.owner}: ${done} ${jid}`);
        removeRecordIfSame(DIR, jid, b);
        for (const account of [b.owner, ...b.members]) {
            // A handoff may be starting the account's next agent, or one outside Herdr have it.
            if (live.has(account) || runSince(account) !== null || runsOutside(account) || roomsWith(account).length) continue;
            try {
                converse.stopDaemon(account);
            } catch (e) {
                log(`${account}: couldn't log out: ${messageOf(e)}`);
            }
        }
    }
}
