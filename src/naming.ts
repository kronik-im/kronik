// Tab titles and agents' names. Pure functions, no I/O.
//
// An agent is known by its name ("bender"), which belongs to its XMPP account
// for good, as its nick. A tab's title shows it ("bender: PROJ-175"), for the
// user to read: Kronik never reads who an agent is from a title.

export const MAX_LABEL_TEXT = 20;

const NAME = /^[a-z]{3,8}$/;

/** Whether `name` can name an agent: it goes into room addresses, paths and titles. */
export const isAgentName = (name: unknown): name is string => typeof name === 'string' && NAME.test(name);

/**
 * The new title for a tab: the agent's name, then text. Text given with the
 * name ("bender: PROJ-175"), or with the number titles once had ("4. PROJ-175"),
 * doesn't double it. Throws when the text is too long, since all tabs share
 * one line of the tab bar.
 */
export function composeLabel(nick: string | null | undefined, text: string): string {
    let bare = String(text)
        .replace(/^\d+\.\s*/, '')
        .trim();
    if (nick && bare.toLowerCase().startsWith(`${nick.toLowerCase()}:`)) bare = bare.slice(nick.length + 1).trim();
    if (!bare) throw new Error('the label text is empty');
    // The host's Herdr draws it, and other agents read it.
    if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(bare)) throw new Error('the label must be one line, with no control characters');
    if (bare.length > MAX_LABEL_TEXT) {
        throw new Error(`label "${bare}" is ${bare.length} characters; keep it to ${MAX_LABEL_TEXT} or fewer`);
    }
    return nick ? `${nick}: ${bare}` : bare;
}

/**
 * The name of an account's agent: its nick. An agent that can't read its
 * account's config still knows it when the account is named after it, as those
 * that Kronik makes are. Null when neither can be a name.
 */
export const agentName = (account: string, nick: string | null | undefined): string | null => [nick, account].find(isAgentName) ?? null;
