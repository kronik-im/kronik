// The calls Kronik makes to the converse CLI. Each takes the account by name,
// so one Kronik process can act for every agent.

import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { run, jsonLines } from './exec.js';

const bin = () => process.env.KRONIK_CONVERSE_BIN || 'converse';

// With an account, the agent's own CONVERSE_ACCOUNT and CONVERSE_SOCKET (from a
// sandbox) must not steer the CLI to another one. With none (null), the
// command acts for the agent whose environment this is.
function envFor(account) {
    if (!account) return process.env;
    const e = { ...process.env };
    delete e.CONVERSE_ACCOUNT;
    delete e.CONVERSE_SOCKET;
    return e;
}
const call = (account, ...args) =>
    run(bin(), account ? [...args, '--account', account] : args, { env: envFor(account) });

/** The configured accounts: [{ name, config, jid }]. */
export const listAccounts = () => jsonLines(run(bin(), ['accounts', '--json'], { env: envFor('-') }));

// An agent given only its daemon's socket (CONVERSE_SOCKET) may have no
// account configs it can read, missing or unreadable. For its own account
// (CONVERSE_ACCOUNT) the room and owner then come from the variables Kronik
// starts each agent with.
const socketOnly = () => Boolean(process.env.CONVERSE_SOCKET);
const ownAccountFromEnv = (account) =>
    socketOnly() && process.env.CONVERSE_ACCOUNT === account
        ? {
              name: account,
              jid: null,
              owner: process.env.CONVERSE_OWNER || null,
              room: process.env.CONVERSE_ROOM || null,
              fromEnv: true,
          }
        : null;

// The configs are there but out of reach, as opposed to broken or missing.
// A file read that failed has the code; a converse that ran and failed has an
// exit status and says why. A converse that couldn't be started has neither.
const DENIED = ['EACCES', 'EPERM'];
const hidden = (e) =>
    DENIED.includes(e.code) || (e.status !== undefined && DENIED.some((c) => e.message.includes(`${c}:`)));

/** {@link listAccounts}, or none when an agent with only its socket can't read them. */
export function visibleAccounts() {
    try {
        return listAccounts();
    } catch (e) {
        if (socketOnly() && hidden(e)) return [];
        throw e;
    }
}

/** An account's config file: owner, the send policy's rooms. */
export function accountConfig(account, accounts = visibleAccounts()) {
    const a = accounts.find((x) => x.name === account);
    // Configs that can be read and lack the account mean it's gone.
    if (!a) return accounts.length ? null : ownAccountFromEnv(account);
    let cfg;
    try {
        cfg = JSON.parse(readFileSync(a.config, 'utf8'));
    } catch (e) {
        const own = hidden(e) && ownAccountFromEnv(account);
        if (own) return own;
        throw e;
    }
    return { name: a.name, jid: a.jid, owner: cfg.owner ?? null, room: cfg.policy?.rooms?.[0] ?? null };
}

export const send = (account, to, text) => call(account, 'send', to, text);

// Without text the daemon keeps the status message it has; '' clears it.
export const setPresence = (account, show, text) =>
    call(account, 'presence', 'set', show, ...(text === undefined ? [] : [text]));

export const stopDaemon = (account) => call(account, 'daemon', 'stop');

/** Map of nick to { jid, affiliation, role, presence, status }. */
export function occupants(account, room) {
    const list = jsonLines(call(account, 'rooms', 'occupants', room, '--json'));
    return new Map(list.map((o) => [o.nick, o]));
}

/** The ids of the account's own messages in a conversation's recent history. */
export function ownMessageIds(account, conversation) {
    const msgs = jsonLines(call(account, 'read', conversation, '--json'));
    return new Set(msgs.filter((m) => m.direction === 'outgoing').map((m) => m.id));
}

/**
 * Start `converse watch --inbox --json` for an account. Returns the child;
 * its stdout carries one {"type": "message", "message": {...}} per line.
 */
export const watch = (account) =>
    spawn(bin(), ['watch', '--inbox', '--json', '--full', '--account', account], {
        env: envFor(account),
        stdio: ['ignore', 'pipe', 'pipe'],
    });
