// Tab labels, nicknames and account names. Pure functions, no I/O.
//
// The user numbers tabs in the order they opened them, as a "N. " prefix on
// the label ("4. CSH-175/PR 415"). That number names the agent: its room
// nickname is tab-N and its XMPP account <prefix>-tab-N.

export const MAX_LABEL_TEXT = 20;

/** The number prefix of a label ("4. CSH-175" gives 4), or null. */
export function tabNumber(label) {
    const m = /^(\d+)(\.|\s|$)/.exec(label ?? '');
    return m ? Number(m[1]) : null;
}

/** The label prefix ("4. "), or "" when the label has none. */
export function labelPrefix(label) {
    const m = /^(\d+)\./.exec(label ?? '');
    return m ? `${m[1]}. ` : '';
}

/**
 * The new label for a tab: its old prefix, then text. Text given with a
 * prefix ("4. CSH-175") doesn't double it. Throws when the text is too long,
 * since all tabs share one line of the tab bar.
 */
export function composeLabel(current, text) {
    const bare = String(text).replace(/^\d+\.\s*/, '').trim();
    if (!bare) throw new Error('the label text is empty');
    // The host's Herdr draws it, and other agents read it.
    if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(bare)) throw new Error('the label must be one line, with no control characters');
    if (bare.length > MAX_LABEL_TEXT) {
        throw new Error(`label "${bare}" is ${bare.length} characters; keep it to ${MAX_LABEL_TEXT} or fewer`);
    }
    return labelPrefix(current) + bare;
}

/** A tab with only its number ("7." or "7"), as the user leaves an empty one. */
export function isBareLabel(label) {
    return /^\d+\.?\s*$/.test(label ?? '');
}

export const nickFor = (n) => `tab-${n}`;

export const accountFor = (prefix, n) => `${prefix}-tab-${n}`;

/** The tab number of an account name ("converse-tab-3" gives 3), or null. */
export function accountNumber(account) {
    const m = /-tab-(\d+)$/.exec(account ?? '');
    return m ? Number(m[1]) : null;
}

/**
 * The lowest tab number from 1 to max that no tab in the workspace uses and
 * that has an account. Null when there is none.
 */
export function freeTabNumber(labels, max, hasAccount = () => true) {
    const used = new Set(labels.map(tabNumber).filter((n) => n !== null));
    for (let n = 1; n <= max; n++) {
        if (!used.has(n) && hasAccount(n)) return n;
    }
    return null;
}
