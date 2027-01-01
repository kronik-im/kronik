// Room messages waiting for the room's occupants, which say whether the sender
// is a member. The daemon prints what an agent missed before it is back in its
// rooms, and until then it can't say who is in them. So each room has a line
// of its own: its messages are judged in order, once its occupants are known,
// and a room that can't be joined holds up no other.
//
// `converse watch --inbox` prints a message once, so those held are kept in a
// file per account, held/<account>.json, for a relay that restarts.

import { readState, writeState, recordFile } from './config.js';
import type { Message, Occupant } from './converse.js';
import { messageOf } from './json.js';

const OCCUPANTS_TTL_MS = 60_000;
const RETRY_MS = 5_000;
// Tries rather than time, which also passes while the computer sleeps. At
// least ten minutes.
const MAX_TRIES = 120;

const roomOf = (msg: Message) => (msg.conversation ?? '').toLowerCase();
const nickOf = (msg: Message) => msg.nick ?? (msg.from ?? '').split('/').slice(1).join('/');

export type Occupants = ReadonlyMap<string, Occupant>;

interface HoldOptions {
    /** The room's occupants, by nick. Rejects while the daemon isn't in the room. */
    lookup: (account: string, room: string) => Promise<Occupants>;
    /**
     * Relays the message, or not. If it throws, the message is held and judged again later.
     * `fresh` is whether the occupants were asked for after it came. Without that, someone
     * else may have had its sender's name before: it can return 'stale' to have them asked again.
     */
    judge: (account: string, msg: Message, occupants: Occupants, fresh: boolean) => unknown;
    /** The message was given up on. */
    drop: (account: string, msg: Message) => void;
    /** Whether the account still has an agent. */
    active: (account: string) => boolean;
    log: (text: string) => void;
    retryMs?: number;
    maxTries?: number;
}

interface Item {
    msg: Message;
    seq: number;
    tries: number;
}

export function createHold({ lookup, judge, drop, active, log, retryMs = RETRY_MS, maxTries = MAX_TRIES }: HoldOptions) {
    const held = new Map<string, Item[]>(); // by account, oldest first
    const lists = new Map<string, { at: number; seq: number; map: Occupants }>(); // by "account room"
    const running = new Set<string>(); // keys being settled
    const timers = new Map<string, NodeJS.Timeout>(); // key -> the timer of its next try, while one is due
    // Orders the messages' arrivals and the lookups, which may share a millisecond.
    let seq = 0;

    const file = (account: string) => recordFile('held', account);
    const itemsOf = (account: string): Item[] => {
        let items = held.get(account);
        if (!items) {
            items = readState<Message[]>(file(account), []).map((msg) => ({ msg, seq: ++seq, tries: 0 }));
            held.set(account, items);
        }
        return items;
    };
    const save = (account: string, items: Item[]) => {
        held.set(account, items);
        writeState(
            file(account),
            items.map((i) => i.msg),
        );
    };
    const remove = (account: string, item: Item) => {
        try {
            save(
                account,
                itemsOf(account).filter((i) => i !== item),
            );
        } catch (e) {
            // Gone from memory all the same. After a restart, `judge` skips it.
            log(`${account}: failed to save that ${item.msg.id} is no longer held: ${messageOf(e)}`);
        }
    };
    const inRoom = (account: string, room: string) => itemsOf(account).filter((i) => roomOf(i.msg) === room);

    // Never rejects: what goes wrong is logged, and tried again.
    async function settle(account: string, room: string): Promise<void> {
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
                if (!list || (!known && list.seq <= item.seq)) {
                    const asked = { at: Date.now(), seq: ++seq };
                    const map = await lookup(account, room);
                    // We'd be on it ourselves.
                    if (!map.size) throw new Error('no occupants listed');
                    lists.set(key, { ...asked, map });
                    continue;
                }
                if (judge(account, item.msg, list.map, list.seq > item.seq) === 'stale') {
                    lists.delete(key);
                    continue;
                }
                remove(account, item);
            }
        } catch (e) {
            lists.delete(key);
            retry(account, room, key, messageOf(e));
        } finally {
            running.delete(key);
        }
    }

    function retry(account: string, room: string, key: string, why: string): void {
        const items = inRoom(account, room);
        if (items.some((i) => i.tries === 0)) log(`${account}: holding ${items.length} from ${room}: ${why}`);
        for (const item of items) {
            if (++item.tries < maxTries) continue;
            try {
                drop(account, item.msg);
            } catch (e) {
                // Such as a full disk. It is dropped at the next try.
                log(`${account}: failed to drop ${item.msg.id}: ${messageOf(e)}`);
                continue;
            }
            remove(account, item);
            log(`${account}: dropped ${item.msg.id} from ${nickOf(item.msg)} in ${room}, sender not verified: ${why}`);
        }
        if (inRoom(account, room).length) {
            const again = () => {
                timers.delete(key);
                void settle(account, room);
            };
            timers.set(key, setTimeout(again, retryMs));
        }
    }

    // A room whose next try is due already waits for that, so that a burst of
    // messages asks once, and doesn't use up the tries of those before it.
    const start = async (account: string, room: string): Promise<void> => {
        if (!timers.has(`${account} ${room}`)) await settle(account, room);
    };

    return {
        /** Judge a room message as soon as its room's occupants are known, after those before it. */
        add(account: string, msg: Message) {
            try {
                save(account, [...itemsOf(account), { msg, seq: ++seq, tries: 0 }]);
            } catch (e) {
                // Held in memory all the same, so only a restart would lose it.
                log(`${account}: failed to save that ${msg.id} is held: ${messageOf(e)}`);
            }
            return start(account, roomOf(msg));
        },
        has: (account: string, id: string) => itemsOf(account).some((i) => i.msg.id === id),
        /** Go on with what an account has held, such as from before the relay restarted. */
        resume: (account: string) => Promise.all([...new Set(itemsOf(account).map((i) => roomOf(i.msg)))].map((room) => start(account, room))),
        /** The account's daemon went away: what it said of its rooms no longer holds. */
        forget(account: string) {
            for (const key of lists.keys()) if (key.startsWith(`${account} `)) lists.delete(key);
        },
    };
}
