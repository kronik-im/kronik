// How a message gets to an agent, which is separate from where the agent runs
// (see host.ts). Each way to deliver is a Delivery, and an agent has exactly
// one. So far that is typing, for the hosts whose seats are terminals.

import { sandboxedIn } from './accounts.js';
import { agentForAccount, allAgents } from './agents.js';
import { tellHeldBack } from './held-back.js';
import { isIdle, type Host, type Seat, type Terminal } from './host.js';
import { messageOf } from './json.js';
import { log } from './log.js';
import { flush, pending } from './queue.js';
import { ensureRuns, inRun } from './runs.js';

/** An agent to deliver to. */
export interface Recipient {
    account: string;
    seat: Seat;
}

export interface Delivery {
    /** Whether an idle agent can take a message now. If not, it is asked again in a few seconds. */
    ready(to: Recipient): boolean;
    /** Give it the text as a prompt. Throws when that fails, and the text is kept. */
    send(to: Recipient, text: string): void;
}

// The accounts whose messages wait on a draft, to log only the changes.
const held = new Set<string>();

/** Type it into the agent's terminal. */
export const typing = (terminal: Terminal): Delivery => ({
    // The user may be halfway through typing a prompt, which the message
    // would be sent with: wait until they send it or clear it. They can still
    // start typing in the moment between this read and the message going in.
    ready({ account, seat }) {
        if (seat.agent !== 'claude') return true;
        const draft = claudeDraft(terminal.screen(seat.key));
        if (draft !== held.has(account)) {
            log(`${account}: ${draft ? 'holding messages while the user has a draft' : 'draft gone, delivering'}`);
            if (draft) held.add(account);
            else held.delete(account);
        }
        return !draft;
    },
    send: ({ seat }, text) => terminal.prompt(seat.key, text),
});

/** The one way to deliver to the agents in a host, or null when there is none. */
const deliveryIn = (host: Host): Delivery | null => (host.terminal ? typing(host.terminal) : null);

/** Deliver an agent's queued messages, if its host shows it idle. Returns how many. */
export function deliverIfIdle(account: string, host: Host, key: string): number {
    if (!pending(account).length) return 0;
    const seat = host.seat(key);
    if (!seat || !isIdle(seat.state)) return 0;
    // An agent may go idle before anything else noticed it: its run must start
    // first, which drops the room posts left for an earlier agent.
    // That may be under the key asked for, when the seat has another by now.
    const started = () => inRun(account, key) || inRun(account, seat.key);
    if (!started()) {
        ensureRuns(allAgents());
        // It hasn't started when the host couldn't list its agents just now.
        if (!started() || !pending(account).length) return 0;
    }
    const delivery = deliveryIn(host);
    const to = { account, seat };
    if (!delivery?.ready(to)) return 0;
    return flush(account, (text) => delivery.send(to, text), {
        // Another agent may run in the seat by now than when they were queued.
        sandboxed: () => {
            try {
                return sandboxedIn(seat.key);
            } catch (e) {
                log(`${account}: some messages wait: ${messageOf(e)}`);
                throw e;
            }
        },
        holdBack: (from, text) => {
            const agent = agentForAccount(account);
            log(`${account}: held back, as this agent may not be sandboxed: ${text}`);
            void tellHeldBack(host, agent, from, text);
        },
    });
}

// eslint-disable-next-line no-control-regex
const SGR = /\x1b\[([0-9;]*)m/g;

/**
 * A line's text without its SGR escapes, and without the text drawn dim
 * (SGR 2, until 22 or a reset). Colour arguments (38, 48 and 58, with 5;n or
 * 2;r;g;b) aren't parameters of their own, so a 2 in them isn't dim.
 */
export function undimmed(line: string): string {
    let out = '';
    let dim = false;
    let at = 0;
    for (const m of line.matchAll(SGR)) {
        if (!dim) out += line.slice(at, m.index);
        at = m.index + m[0].length;
        const params = m[1] === '' ? [0] : m[1].split(';').map(Number);
        for (let i = 0; i < params.length; i++) {
            const p = params[i];
            if (p === 38 || p === 48 || p === 58) i += params[i + 1] === 5 ? 2 : params[i + 1] === 2 ? 4 : 1;
            else if (p === 2) dim = true;
            else if (p === 0 || p === 22) dim = false;
        }
    }
    return dim ? out : out + line.slice(at);
}

/**
 * Whether Claude Code's input box, on a screen read with its colours, holds
 * text the user typed: the lines between the last two rules of "─" (the top
 * one may carry a label), past the prompt that starts the first of them ("❯",
 * "!" in bash mode, or ">" in older versions). Dim text is the placeholder
 * ("Try ..."), not the user's. False when there is no such box, so that a
 * screen this doesn't know never holds messages back for good.
 */
export function claudeDraft(screen: string): boolean {
    const lines = screen.split('\n').map((l) => l.replace(/\r$/, ''));
    // Rules on the plain text, since a border may be drawn dim.
    const rules = lines.flatMap((l, i) => (/^─.*─{10,}$/.test(l.replace(SGR, '').trim()) ? [i] : []));
    if (rules.length < 2) return false;
    const [top, bottom] = rules.slice(-2);
    const box = lines.slice(top + 1, bottom).map(undimmed);
    if (!/^\s*[❯!>]/.test(box[0] ?? '')) return false;
    const typed = box.join('\n').replace(/^\s*[❯!>]/, '');
    return typed.trim() !== '';
}
