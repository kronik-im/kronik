// The calls Kronik makes to the converse CLI. Each takes the account by name,
// so one Kronik process can act for every agent.

import { readFileSync, realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { run, runAsync, jsonLines } from './exec.js';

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

/** An account's config file: its nick, owner, the send policy's rooms, the restricted socket's dir if it names one. */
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
        // The parser's message quotes the file, which may hold a password, and
        // a sandboxed agent may be shown this error.
        if (e instanceof SyntaxError) throw new Error(`the converse config of ${account} is not valid JSON`);
        throw e;
    }
    // As converse does: the user's own account goes by its JID's name in rooms.
    const fallback = cfg.mode === 'as_user' && typeof cfg.jid === 'string' ? cfg.jid.trim().toLowerCase().split('@')[0] : null;
    return {
        name: a.name,
        jid: a.jid,
        nick: (typeof cfg.nick === 'string' ? cfg.nick.trim() : null) || fallback,
        owner: cfg.owner ?? null,
        // Not a pattern, such as the one that lets it into breakout rooms.
        room: cfg.policy?.rooms?.find((r) => !r.includes('*')) ?? null,
        restrictedDir: cfg.restricted_dir ?? null,
    };
}

export const send = (account, to, text) => call(account, 'send', to, text);

// Without text the daemon keeps the status message it has; '' clears it.
export const setPresence = (account, show, text) =>
    call(account, 'presence', 'set', show, ...(text === undefined ? [] : [text]));

export const stopDaemon = (account) => call(account, 'daemon', 'stop');
export const startDaemon = (account) => call(account, 'daemon', 'start');

/** When each running daemon started, in ms, by its account's name. */
export const runningDaemons = () =>
    new Map(jsonLines(run(bin(), ['daemon', 'status', '--all', '--json'], { env: envFor('-') })).map((d) => [d.account, Date.parse(d.started)]));

/** Start an account's daemon if need be, and wait until it has logged in. */
export async function connected(account, { wait = 20_000, every = 500 } = {}) {
    for (const end = Date.now() + wait; ; await new Promise((r) => setTimeout(r, every))) {
        const s = JSON.parse(call(account, 'daemon', 'start', '--json'));
        if (s.connected && s.authenticated !== false) return;
        if (Date.now() >= end) throw new Error(`the converse account "${account}" can't log in; see: converse daemon status --account ${account}`);
    }
}

/** Start the daemon as needed and verify its restricted endpoint with the installed Converse client. */
export async function restrictedEndpoint(account, cli) {
    const env = { ...envFor(account), CONVERSE_ACCOUNT: account };
    const module = createRequire(realpathSync(cli)).resolve('@converse/daemon/client');
    const { connect, loadConfig } = await import(pathToFileURL(module).href);
    const config = loadConfig(env);
    // Leave time for the bundled launcher to start the harness before handoff's deadline.
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for the restricted Converse connection')), 25_000);
    });
    const endpoint = async () => {
        const client = await connect({ access: 'restricted', env });
        try {
            const socket = client.socket_path;
            if (client.hello.access !== 'restricted' || typeof socket !== 'string' || !isAbsolute(socket)) {
                throw new Error('Converse did not verify a restricted socket');
            }
            return { socket, local: !config.sockets && socket === config.paths.restricted_socket };
        } finally {
            client.close();
        }
    };
    try {
        return await Promise.race([endpoint(), timeout]);
    } finally {
        clearTimeout(timer);
    }
}

/** The converse command, as Kronik runs it. */
export const converseBin = bin;

/**
 * Map of nick to { jid, affiliation, role, presence, status }. Rejects while
 * the daemon isn't in the room (exit 3), and may take long to while it logs in.
 */
export async function occupants(account, room) {
    const args = ['rooms', 'occupants', room, '--json', '--account', account];
    const list = jsonLines(await runAsync(bin(), args, { env: envFor(account) }));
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

// A breakout room: members only, with the members' JIDs shown to everyone in
// it (so the relay can tell who wrote), kept when empty, and not listed.
const BREAKOUT_SETTINGS = ['membersonly=true', 'whois=anyone', 'persistentroom=true', 'publicroom=false'];

/**
 * Create a breakout room, owned by the account and joined as nick, with these
 * JIDs as members. A room that exists already is left as it is, whoever owns
 * it: { created: false }. Creating a room takes full access, so this works
 * only outside a sandbox.
 */
export const createRoom = (account, room, { nick, members = [] }) =>
    JSON.parse(
        call(
            account,
            'rooms', 'create', room, '--nick', nick,
            ...BREAKOUT_SETTINGS.flatMap((s) => ['--set', s]),
            ...members.flatMap((jid) => ['--member', jid]),
            '--json',
        ),
    );

/**
 * Create a workspace room as its spec in the converse config dir says. One
 * that exists already is left as it is: { created: false }. Takes full access.
 */
export const createRoomFromSpec = (account, room) => JSON.parse(call(account, 'rooms', 'create', room, '--json'));

/** Bring a room the account owns in line with its spec. Returns what that changed: { changes, affiliations, kept }. */
export const applyRoomSpec = (account, room) => JSON.parse(call(account, 'rooms', 'config', 'set', room, '--json'));

/**
 * Join a room. The account's daemon may have been started by this very call,
 * and refuses until it has connected, so keep trying for `wait` ms.
 */
export async function joinRoom(account, room, nick, { wait = 20_000, every = 500 } = {}) {
    for (const end = Date.now() + wait; ; await new Promise((r) => setTimeout(r, every))) {
        try {
            return call(account, 'rooms', 'join', room, '--nick', nick);
        } catch (e) {
            if (!/isn't connected to the server/.test(e.message) || Date.now() >= end) throw e;
        }
    }
}

/** Invite a JID to a room the account is in (XEP-0249), so their client offers to join it. */
export const inviteToRoom = (account, room, jid, reason) =>
    call(account, 'rooms', 'invite', room, jid, ...(reason ? ['--reason', reason] : []));

export const leaveRoom = (account, room) => call(account, 'rooms', 'leave', room);

export const destroyRoom = (account, room, reason) => call(account, 'rooms', 'destroy', room, '--reason', reason);
