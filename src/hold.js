// Room messages waiting for the room's occupants, which say whether the sender
// is a member. The daemon prints what an agent missed before it is back in its
// rooms, and until then it can't say who is in them. So each room has a line
// of its own: its messages are judged in order, once its occupants are known,
// and a room that can't be joined holds up no other.
//
// `converse watch --inbox` prints a message once, so those held are kept in a
// file per account, held/<account>.json, for a relay that restarts.

import { readState, writeState, recordFile } from './config.js';

const OCCUPANTS_TTL_MS = 60_000;
const RETRY_MS = 5_000;
// Tries rather than time, which also passes while the computer sleeps. At
// least ten minutes.
const MAX_TRIES = 120;

const roomOf = (msg) => (msg.conversation ?? '').toLowerCase();
const nickOf = (msg) => msg.nick ?? (msg.from ?? '').split('/').slice(1).join('/');

/**
 * lookup(account, room)          resolves to the room's occupants, a Map by nick;
 *                                rejects while the daemon isn't in the room
 * judge(account, msg, occupants) relays the message, or not; if it throws, the
 *                                message is held and judged again later
 * drop(account, msg)             the message was given up on
 * active(account)                whether the account still has an agent
 */
export function createHold({ lookup, judge, drop, active, log, retryMs = RETRY_MS, maxTries = MAX_TRIES }) {
    const held = new Map(); // account -> [{ msg, seq, tries }], oldest first
    const lists = new Map(); // "account room" -> { at, seq, map }
    const running = new Set(); // keys being settled
    const timers = new Map(); // key -> the timer of its next try, while one is due
    // Orders the messages' arrivals and the lookups, which may share a millisecond.
    let seq = 0;

    const file = (account) => recordFile('held', account);
    const itemsOf = (account) => {
        if (!held.has(account)) held.set(account, readState(file(account), []).map((msg) => ({ msg, seq: ++seq, tries: 0 })));
        return held.get(account);
    };
    const save = (account, items) => {
        held.set(account, items);
        writeState(file(account), items.map((i) => i.msg));
    };
    const remove = (account, item) => save(account, itemsOf(account).filter((i) => i !== item));
    const inRoom = (account, room) => itemsOf(account).filter((i) => roomOf(i.msg) === room);

    async function settle(account, room) {
        const key = `${account} ${room}`;
        if (running.has(key)) return;
        running.add(key);
        try {
            while (active(account)) {
                const [item] = inRoom(account, room);
                if (!item) return;
                const list = lists.get(key);
                const known = list && Date.now() - list.at <= OCCUPANTS_TTL_MS && list.map.has(nickOf(item.msg));
                // A list from after the message came has the last word: a
                // sender who isn't on it has left.
                if (!known && !(list?.seq > item.seq)) {
                    const asked = { at: Date.now(), seq: ++seq };
                    const map = await lookup(account, room);
                    // We'd be on it ourselves.
                    if (!map.size) throw new Error('no occupants listed');
                    lists.set(key, { ...asked, map });
                    continue;
                }
                judge(account, item.msg, list.map);
                remove(account, item);
            }
        } catch (e) {
            lists.delete(key);
            retry(account, room, key, e.message);
        } finally {
            running.delete(key);
        }
    }

    function retry(account, room, key, why) {
        const items = inRoom(account, room);
        if (items.some((i) => i.tries === 0)) log(`${account}: holding ${items.length} from ${room}: ${why}`);
        for (const item of items) {
            if (++item.tries < maxTries) continue;
            drop(account, item.msg);
            remove(account, item);
            log(`${account}: dropped ${item.msg.id} from ${nickOf(item.msg)} in ${room}, sender not verified: ${why}`);
        }
        if (inRoom(account, room).length) {
            const again = () => {
                timers.delete(key);
                settle(account, room);
            };
            timers.set(key, setTimeout(again, retryMs));
        }
    }

    // A room whose next try is due already waits for that, so that a burst of
    // messages asks once, and doesn't use up the tries of those before it.
    const start = (account, room) => (timers.has(`${account} ${room}`) ? undefined : settle(account, room));

    return {
        /** Judge a room message as soon as its room's occupants are known, after those before it. */
        add(account, msg) {
            save(account, [...itemsOf(account), { msg, seq: ++seq, tries: 0 }]);
            return start(account, roomOf(msg));
        },
        has: (account, id) => itemsOf(account).some((i) => i.msg.id === id),
        /** Go on with what an account has held, such as from before the relay restarted. */
        resume: (account) => Promise.all([...new Set(itemsOf(account).map((i) => roomOf(i.msg)))].map((room) => start(account, room))),
        /** The account's daemon went away: what it said of its rooms no longer holds. */
        forget(account) {
            for (const key of lists.keys()) if (key.startsWith(`${account} `)) lists.delete(key);
        },
    };
}
