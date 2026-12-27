// Messages waiting to be typed into an agent's pane, one file each, until
// Herdr shows the agent idle. Files, not memory, so that both the relay and
// the status hook (which sees the agent go idle first) can deliver them.

import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, rmdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from './config.js';

interface Queued {
    id: string;
    text: string;
    postedAt?: string | null;
}

const dir = (account: string) => join(stateDir(), 'queue', account);

/** A queued message, by its file's name. Its type is Kronik's own word, which wrote it. */
const read = (account: string, file: string): Queued => JSON.parse(readFileSync(join(dir(account), file), 'utf8'));

// Several messages may be queued in one millisecond, and must keep their order.
let lastStamp = 0;

/** Queue a message. `postedAt` is a room post's time, for {@link dropRoomPostsBefore}. */
export function enqueue(account: string, id: string, text: string, { postedAt }: Pick<Queued, 'postedAt'> = {}): void {
    const d = dir(account);
    mkdirSync(d, { recursive: true });
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    const name = `${lastStamp.toString().padStart(15, '0')}-${id.replace(/[^\w-]/g, '_')}.json`;
    writeFileSync(join(d, `.${name}`), JSON.stringify({ id, text, postedAt }));
    renameSync(join(d, `.${name}`), join(d, name));
}

export function pending(account: string): string[] {
    try {
        return readdirSync(dir(account))
            .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
            .sort();
    } catch {
        return [];
    }
}

/** Drop the queued room posts from before `since` (ms): they were for an earlier agent. */
export function dropRoomPostsBefore(account: string, since: number): void {
    for (const f of pending(account)) {
        try {
            const { postedAt } = read(account, f);
            if (postedAt && Date.parse(postedAt) < since) rmSync(join(dir(account), f), { force: true });
        } catch {
            // Delivered meanwhile, or junk, which flush removes.
        }
    }
}

/**
 * Deliver what's queued for an account with deliver(text), oldest first, all
 * in one prompt, then drop it. Only one process delivers for an account at a
 * time (the lock is a directory, which mkdir makes atomically); a second
 * returns at once and leaves it to the first.
 */
export function flush(account: string, deliver: (text: string) => void): number {
    const files = pending(account);
    if (!files.length) return 0;
    const lock = join(dir(account), '.lock');
    // A lock left by a process that died while delivering.
    try {
        if (Date.now() - statSync(lock).mtimeMs > 60_000) rmdirSync(lock);
    } catch {
        // No lock.
    }
    try {
        mkdirSync(lock);
    } catch {
        return 0;
    }
    try {
        const items: (Queued & { f: string })[] = [];
        for (const f of pending(account)) {
            try {
                items.push({ f, ...read(account, f) });
            } catch {
                rmSync(join(dir(account), f), { force: true });
            }
        }
        if (!items.length) return 0;
        deliver(items.map((i) => i.text).join('\n'));
        for (const i of items) rmSync(join(dir(account), i.f), { force: true });
        return items.length;
    } finally {
        rmdirSync(lock);
    }
}
