// What the user hears of a message that a sandboxed agent wrote to one that
// isn't, which Kronik didn't pass on: see mayDirect in relay-rules.ts.

import type { Agent } from './agents.js';
import * as converse from './converse.js';
import type { Host } from './host.js';
import { messageOf } from './json.js';
import { log } from './log.js';
import { runSince } from './runs.js';

/**
 * Tell the user of a message that was held back from `agent`: in a direct
 * message from it, which reaches them anywhere. Else through its host, as when
 * the agent has gone, since sending would log it in again. `more` is whether
 * this is only said of the sender's first post.
 */
export async function tellHeldBack(
    host: Host,
    agent: Pick<Agent, 'account' | 'nick' | 'owner'> | null,
    from: string,
    text: string,
    more = false,
): Promise<void> {
    const to = agent?.nick ?? 'an agent that has gone';
    const what =
        `Kronik held back this message from ${to}, as ${from} may be sandboxed and ${to} may not be: "${text}". ` +
        `${to} hasn't seen it, so if you want it done, say what to do, here or in the room.` +
        (more ? ` What else ${from} posts there is held back too, without a message like this.` : '');
    try {
        if (!agent || runSince(agent.account) === null) throw new Error('the agent has gone');
        if (!agent.owner) throw new Error("the account's config names no owner");
        await converse.sendAsync(agent.account, agent.owner, what);
    } catch (e) {
        log(`${agent?.account ?? to}: couldn't tell the user in a direct message: ${messageOf(e)}`);
        host.notify('Kronik held back a message', what);
    }
}
