// The calls Kronik makes to the converse CLI. Each takes the account by name,
// so one Kronik process can act for every agent.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isAgentName } from './naming.js';
import { codeDir } from './paths.js';
import { onPath, run, runAsync, jsonLines } from './exec.js';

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

const callAsync = (account, args, opts) => runAsync(bin(), [...args, '--account', account], { env: envFor(account), ...opts });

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
        mode: cfg.mode ?? null,
        nick: (typeof cfg.nick === 'string' ? cfg.nick.trim() : null) || fallback,
        owner: cfg.owner ?? null,
        // Not a pattern, such as the one that lets it into breakout rooms.
        room: cfg.policy?.rooms?.find((r) => !r.includes('*')) ?? null,
        restrictedDir: cfg.restricted_dir ?? null,
    };
}

/**
 * What the account `name` is to a workspace, { room }: 'agent', its agent's;
 * 'unset', one in its room whose "mode" isn't "bot" or whose "nick" can't be
 * an agent's name; 'unreadable', when its config can't be read, so it may be;
 * or null, none of its agents'. An account belongs to the workspace whose room
 * is the first in its send policy. The user's own is told by its mode.
 */
export function accountRole(ws, name, accounts) {
    let cfg;
    try {
        cfg = accountConfig(name, accounts);
    } catch {
        return 'unreadable';
    }
    if (!cfg || !ws.room || cfg.mode === 'as_user' || cfg.room?.trim().toLowerCase() !== ws.room) return null;
    return cfg.fromEnv || (cfg.mode === 'bot' && isAgentName(cfg.nick)) ? 'agent' : 'unset';
}

/** The names of a workspace's agent accounts among `accounts`, in the order they are given out. */
export const agentAccounts = (ws, accounts) => accounts.map((a) => a.name).filter((name) => accountRole(ws, name, accounts) === 'agent').sort();

export const send = (account, to, text) => call(account, 'send', to, text);

// Without text the daemon keeps the status message it has; '' clears it.
export const setPresence = (account, show, text) =>
    call(account, 'presence', 'set', show, ...(text === undefined ? [] : [text]));

export const stopDaemon = (account) => call(account, 'daemon', 'stop');
export const startDaemon = (account) => call(account, 'daemon', 'start');

/** When each running daemon started, in ms, by its account's name. */
export const runningDaemons = () =>
    new Map(jsonLines(run(bin(), ['daemon', 'status', '--all', '--json'], { env: envFor('-') })).map((d) => [d.account, Date.parse(d.started)]));

/** An account's daemon runs, but can't log in. */
export class LoginError extends Error {}

/** Start an account's daemon if need be, and wait until it has logged in. */
export async function connected(account, { wait = 20_000, every = 500 } = {}) {
    for (const end = Date.now() + wait; ; await new Promise((r) => setTimeout(r, every))) {
        const s = JSON.parse(await callAsync(account, ['daemon', 'start', '--json']));
        if (s.connected && s.authenticated !== false) return;
        if (Date.now() >= end) throw new LoginError(`the converse account "${account}" can't log in; see: converse daemon status --account ${account}`);
    }
}

export const stop = (account) => callAsync(account, ['daemon', 'stop']);

/** The config file of an account. */
export function configOf(account) {
    const a = listAccounts().find((x) => x.name === account);
    if (!a) throw new Error(`there is no converse account "${account}"`);
    return a.config;
}

/** Why the server refused, as converse names it with --json ("conflict"), or null. */
export function conditionOf(e) {
    try {
        return JSON.parse(e.stdout).error.condition ?? null;
    } catch {
        return null;
    }
}

/** An invite, as its token, to register the account `username` on the server of `account`, which must let it. */
export const createInvite = async (account, username) =>
    JSON.parse(await callAsync(account, ['invites', 'create', username, '--json'])).token;

/** Register a configured account. Its password is made up, and kept in the keyring, unless it has one. */
export const registerAccount = (account, token) => callAsync(account, ['accounts', 'register', '--token', token, '--json'], { timeout: 60_000 });

/** Make a JID a member of a room the account owns, and change nothing else there. False when it is banned. */
export async function addMember(account, room, jid) {
    const input = JSON.stringify({ affiliations: { member: [jid] } });
    const { kept = [] } = JSON.parse(await callAsync(account, ['rooms', 'config', 'set', room, '--file', '-', '--json'], { input }));
    return !kept.some((k) => k.affiliation === 'outcast');
}

/** converse's own client module, next to the command at `cli`. */
const clientPath = (cli) => createRequire(realpathSync(cli)).resolve('@converse/daemon/client');
const clientModule = (cli) => import(pathToFileURL(clientPath(cli)).href);
const cliPath = () => onPath(bin(), process.env.PATH) ?? bin();

/**
 * The skill that comes with the converse command: { cli, dir }, with `dir` null
 * when it isn't in converse's own package (a wrapper script, say), or that
 * has none. Null without a converse command.
 */
export function cliSkill() {
    const cli = cliPath();
    if (!isAbsolute(cli) || !existsSync(cli)) return null;
    try {
        const dir = codeDir(dirname(realpathSync(cli)), (d) => existsSync(join(d, 'package.json')));
        const { name } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        const skill = join(dir, 'skill');
        if (name === '@converse/cli' && existsSync(join(skill, 'SKILL.md'))) return { cli, dir: realpathSync(skill) };
    } catch {
        // In no package, or one that can't be read.
    }
    return { cli, dir: null };
}

/** Throw when {@link approveContact} would find no client module, as beside a wrapper script or a version manager's shim. */
export function checkClient() {
    try {
        clientPath(cliPath());
    } catch {
        throw new Error(`${cliPath()} isn't in converse's own package, so it may be a wrapper; set KRONIK_CONVERSE_BIN to the path of the converse command that it runs`);
    }
}

/**
 * Put a JID on an agent account's roster, and accept its subscription request
 * before it comes. The command would connect with the restricted access an
 * agent has, which may not do this.
 */
export async function approveContact(account, jid, { timeout = 30_000 } = {}) {
    const { connect } = await clientModule(cliPath());
    const client = await connect({ access: 'full', env: { ...envFor(account), CONVERSE_ACCOUNT: account } });
    let timer;
    const late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${timeout / 1000}s`)), timeout);
    });
    try {
        await Promise.race([client.request('contacts.add', { jid, approve: true }), late]);
    } finally {
        clearTimeout(timer);
        client.close();
    }
}

/** Start the daemon as needed and verify its restricted endpoint with the installed Converse client. */
export async function restrictedEndpoint(account, cli) {
    const env = { ...envFor(account), CONVERSE_ACCOUNT: account };
    const { connect, loadConfig } = await clientModule(cli);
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
