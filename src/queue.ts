// Messages waiting to be typed into an agent's pane, one file each, until
// Herdr shows the agent idle. Files, not memory, so that both the relay and
// the status hook (which sees the agent go idle first) can deliver them.

import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, rmdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Sandboxed } from './accounts.js';
import { stateDir } from './config.js';
import { mayDirect } from './relay-rules.js';

interface Queued {
    id: string;
    text: string;
    postedAt?: string | null;
    /** Its sender's name, if that may be sandboxed: then it is only for an agent that is. */
    unsafeFrom?: string;
}

const dir = (account: string) => join(stateDir(), 'queue', account);

/** A queued message, by its file's name. Its type is Kronik's own word, which wrote it. */
const read = (account: string, file: string): Queued => JSON.parse(readFileSync(join(dir(account), file), 'utf8'));

// Several messages may be queued in one millisecond, and must keep their order.
let lastStamp = 0;

/** Queue a message. `postedAt` is a room post's time, for {@link dropRoomPostsBefore}. */
export function enqueue(account: string, id: string, text: string, { postedAt, unsafeFrom }: Pick<Queued, 'postedAt' | 'unsafeFrom'> = {}): void {
    const d = dir(account);
    mkdirSync(d, { recursive: true });
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    const name = `${lastStamp.toString().padStart(15, '0')}-${id.replace(/[^\w-]/g, '_')}.json`;
    writeFileSync(join(d, `.${name}`), JSON.stringify({ id, text, postedAt, unsafeFrom }));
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
 * returns at once and leaves it to the first. What may come from a sandboxed
 * agent goes to `holdBack` instead, unless the agent it is for may get it, by
 * `sandboxed()`: whether that one is. When that throws, as it can't be told now,
 * it stays queued, and the rest is delivered. When another callback throws, all
 * that is left stays queued.
 */
export function flush(
    account: string,
    deliver: (text: string) => void,
    { sandboxed, holdBack }: { sandboxed: () => Sandboxed; holdBack: (from: string, text: string) => void },
): number {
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
        let items: (Queued & { f: string })[] = [];
        for (const f of pending(account)) {
            try {
                items.push({ f, ...read(account, f) });
            } catch {
                rmSync(join(dir(account), f), { force: true });
            }
        }
        const unsafe = items.filter((i) => i.unsafeFrom);
        let verdict: 'deliver' | 'hold back' | 'wait' = 'deliver';
        if (unsafe.length) {
            try {
                verdict = mayDirect({ senderSandboxed: null, receiverSandboxed: sandboxed() }) ? 'deliver' : 'hold back';
            } catch {
                verdict = 'wait';
            }
        }
        if (verdict === 'hold back') {
            for (const { f, unsafeFrom = '', text } of unsafe) {
                holdBack(unsafeFrom, text);
                rmSync(join(dir(account), f), { force: true });
            }
        }
        if (verdict !== 'deliver') items = items.filter((i) => !i.unsafeFrom);
        if (!items.length) return 0;
        deliver(items.map((i) => i.text).join('\n'));
        for (const i of items) rmSync(join(dir(account), i.f), { force: true });
        return items.length;
    } finally {
        rmdirSync(lock);
    }
}
