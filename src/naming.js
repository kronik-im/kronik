// Tab titles, agents' names and account names. Pure functions, no I/O.
//
// An agent is known by its name ("bender"), which belongs to its XMPP account
// (<prefix>-bender) for good. A tab's title shows it ("bender: PROJ-175"), for
// the user to read: Kronik never reads who an agent is from a title.

export const MAX_LABEL_TEXT = 20;

const NAME = /^[a-z]{3,8}$/;

/** Whether `name` can name an agent: it goes into room addresses, paths and titles. */
export const isAgentName = (name) => typeof name === 'string' && NAME.test(name);

/**
 * The new title for a tab: the agent's name, then text. Text given with the
 * name ("bender: PROJ-175"), or with the number titles once had ("4. PROJ-175"),
 * doesn't double it. Throws when the text is too long, since all tabs share
 * one line of the tab bar.
 */
export function composeLabel(nick, text) {
    let bare = String(text).replace(/^\d+\.\s*/, '').trim();
    if (nick && bare.toLowerCase().startsWith(`${nick.toLowerCase()}:`)) bare = bare.slice(nick.length + 1).trim();
    if (!bare) throw new Error('the label text is empty');
    // The host's Herdr draws it, and other agents read it.
    if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(bare)) throw new Error('the label must be one line, with no control characters');
    if (bare.length > MAX_LABEL_TEXT) {
        throw new Error(`label "${bare}" is ${bare.length} characters; keep it to ${MAX_LABEL_TEXT} or fewer`);
    }
    return nick ? `${nick}: ${bare}` : bare;
}

/** The number in the name of an account from before they had the agent's ("kronik-tab-3" gives 3), or null. */
export function accountNumber(prefix, account) {
    if (!account?.startsWith(`${prefix}-tab-`)) return null;
    const n = account.slice(prefix.length + '-tab-'.length);
    return /^[1-9]\d*$/.test(n) ? Number(n) : null;
}

/** The agent's name in an account's, for a workspace's prefix ("kronik-bender" gives "bender"), or null. */
export function nameInAccount(prefix, account) {
    const name = account?.startsWith(`${prefix}-`) ? account.slice(prefix.length + 1) : null;
    return isAgentName(name) ? name : null;
}

/**
 * Whether an account is named like an agent's of a workspace. One of the
 * user's own may be too ("kronik-admin"): converse.js's accountRole tells.
 */
export const looksLikeAgents = (prefix, account) => accountNumber(prefix, account) !== null || nameInAccount(prefix, account) !== null;

/** Accounts in the order they are given out: those with a number first, by number. */
export const inOrder = (prefix, accounts) =>
    accounts.toSorted((a, b) => (accountNumber(prefix, a) ?? Infinity) - (accountNumber(prefix, b) ?? Infinity) || (a < b ? -1 : a > b ? 1 : 0));

/**
 * The name of an account's agent: the one in the account's name, which is its
 * nick too. For an account with a number, the nick in its converse config, or
 * "tab-N" if that can't name an agent.
 */
export const agentName = (prefix, account, nick) =>
    nameInAccount(prefix, account) ?? (isAgentName(nick) ? nick : `tab-${accountNumber(prefix, account)}`);
