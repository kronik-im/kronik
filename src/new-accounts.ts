// Makes the XMPP account of an agent: on demand, when a workspace has none free
// for one that starts (see withAccount), and up front, for `kronik setup`.
//
// An account is marked, unfinished/<account>.json: { pid, at, token, registered,
// stuck }, from before its config is written until every step is done, so no
// agent gets it before then (see accounts.js). `pid` is the process at work on
// it. One that failed or died leaves the mark, and the next try goes on with it,
// with the invite `token` it had, since the server reserves the name for that.
// `stuck` is set when what failed is wrong with that account alone, to true or
// the time until which it is, so that the next try makes another. Only choosing the account takes the lock: the server
// may be slow.
//
// This acts as the user's own accounts, so it runs only outside the sandbox.

import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as converse from './converse.js';
import {
    configFile,
    entryOf,
    loadConfig,
    readState,
    recordFile,
    removeRecord,
    socketPath,
    writeState,
    type Config,
    type ConfiguredWorkspace,
} from './config.js';
import { messageOf } from './json.js';
import { RECONCILE_MS } from './relay-socket.js';
import { accountShape, completeAccount, domainOf, hasPassword, norm, readObject, save, userAccount, type AccountFile } from './account-files.js';
import { planNames, takeName } from './names.js';
import { NoAccountError, UNFINISHED, processAlive, unfinishedAccounts, withLock, type UnfinishedMark } from './accounts.js';

type Accounts = readonly converse.Account[];

/** Where an account is made: a workspace, and the accounts there are. */
interface Place {
    config: Config;
    ws: ConfiguredWorkspace;
    accounts: Accounts;
}

/** The names of the user's accounts that make agents' accounts. */
interface Makers {
    owner: string;
    inviter: string;
}

const MAX_AGENTS = 10;
// Longer than an attempt can take, in case its pid is another process's by now.
const ATTEMPT_MS = 10 * 60_000;
// How long to leave a name that the server keeps reserved for an invite. How
// long that lasts is up to the server (ejabberd's token_expire_seconds).
const RESERVED_MS = 10 * 60_000;

type Mark = UnfinishedMark | null | undefined;
const inProgress = (mark: Mark) => Boolean(mark?.pid && processAlive(mark.pid) && Date.now() - (mark.at ?? 0) < ATTEMPT_MS);
const roomOf = (raw: AccountFile | null) => raw?.policy?.rooms?.find((r) => !r.includes('*'));

function maxAgents(config: Config, ws: ConfiguredWorkspace): number {
    const max = entryOf(config.workspaces, ws.label).max_agents ?? MAX_AGENTS;
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1)
        throw new Error(`"max_agents" of "${ws.label}" in ${configFile()} must be a whole number above 0`);
    return max;
}

/** Something is wrong with this one account, and another may still work. `until` is when that is over, if it's known. */
class StuckError extends Error {
    constructor(
        message: string,
        readonly until: number | true = true,
    ) {
        super(message);
    }
}
const isStuck = (mark: Mark) => mark?.stuck === true || (typeof mark?.stuck === 'number' && mark.stuck > Date.now());

/** The user's converse account that a workspace's entry names, if it does. */
export function accountSetting(config: Config, label: string, key: 'owner_account' | 'invite_account'): string | undefined {
    const name = entryOf(config.workspaces, label)[key] ?? undefined;
    if (name !== undefined && typeof name !== 'string') throw new Error(`"${key}" of "${label}" in ${configFile()} must be the name of a converse account`);
    return name;
}

/**
 * The user's accounts that make agents' accounts: { owner, inviter }, by name.
 * `owner` owns the room, and `inviter` asks the agents' server for invites,
 * which it gives only to accounts of its own. Throws when they can't.
 */
export function makersFor({
    config,
    label,
    accounts,
    jid,
    as,
    invitesAs,
}: Omit<Place, 'ws'> & {
    label: string;
    /** An agent's JID. */
    jid: string;
    /** The accounts that the user named, if any. */
    as?: string;
    invitesAs?: string;
}): Makers {
    const owner = userAccount(as ?? accountSetting(config, label, 'owner_account'), accounts, config);
    const inviter = userAccount(invitesAs ?? accountSetting(config, label, 'invite_account') ?? owner.name, accounts, config);
    if (domainOf(norm(inviter.jid ?? '')) !== domainOf(jid)) {
        throw new Error(
            `the agents' server, ${domainOf(jid)}, gives invites only to accounts of its own, and "${inviter.name}" is ${inviter.jid}; ` +
                `set "invite_account" of "${label}" in ${configFile()} to a converse account of yours on that server`,
        );
    }
    converse.checkClient(); // The last step needs it, and by then the account is registered.
    return { owner: owner.name, inviter: inviter.name };
}

/**
 * The account to make next, or to go on with: { name, file, raw, config }, with
 * its config as it is and as it should be. A stuck one is tried only when no
 * other can be made, the one tried longest ago first. Changes nothing, and
 * throws when there can be none. Its room, owner and server are those of the
 * others.
 */
function choose({ config, ws, accounts }: Place) {
    const names = converse.agentAccounts(ws, accounts);
    const marks = unfinishedAccounts();
    const left = names.filter((n) => marks.has(n) && !inProgress(marks.get(n)));
    const max = maxAgents(config, ws);
    let name = left.find((n) => !isStuck(marks.get(n)));
    if (names.length >= max) name ??= left.sort((a, b) => (marks.get(a)?.at ?? 0) - (marks.get(b)?.at ?? 0))[0];
    const { agents, free } = planNames(config, accounts, (a) => converse.accountConfig(a, accounts)?.nick);
    let nick = agents.find((a) => a.account === name)?.name;
    if (!name) {
        if (names.length >= max) {
            throw new Error(
                `"${ws.label}" has ${names.length} accounts and its "max_agents" is ${max}; close an agent, or raise "max_agents" in its entry in ${configFile()}`,
            );
        }
        name = nick = takeName(free);
    }
    const raws = new Map(names.map((n) => [n, readObject(accounts.find((a) => a.name === n)!.config, accountShape)]));
    const like = [...raws.values()].find((raw) => raw?.jid && raw.owner && roomOf(raw));
    if (!like)
        throw new Error(
            `no account of "${ws.label}" has a room and an owner to go by; set the workspace up with: kronik setup "${ws.label}" --room <jid> --agents <n>`,
        );
    const link = accounts.find((a) => a.name === name)?.config ?? join(dirname(accounts[0].config), `${name}.json`);
    const raw = raws.get(name) ?? null;
    const want = { jid: `${name}@${domainOf(norm(like.jid))}`, owner: norm(like.owner), websocket_url: like.websocket_url, nick, room: norm(roomOf(like)) };
    return { name, file: existsSync(link) ? realpathSync(link) : link, raw, ...completeAccount(raw ?? {}, want) };
}

/** Write to an account's mark, or make it. Undefined removes a field. */
const setMark = (name: string, changes: UnfinishedMark) =>
    writeState(recordFile(UNFINISHED, name), { ...unfinishedAccounts().get(name), ...changes, at: Date.now() }, { mode: 0o600 });
const removeMark = (name: string) => removeRecord(UNFINISHED, name);

/**
 * Mark accounts, [{ name, file }], before their configs are written: no agent
 * gets them until they're finished. One that has a config by now was made by
 * another process, and an agent may have it already.
 */
export const markUnfinished = (accounts: readonly { name: string; file: string }[]): void =>
    withLock(() => {
        for (const { name, file } of accounts) if (!existsSync(file)) setMark(name, {});
    });

async function step<T>(what: string, fn: () => T | Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (e) {
        if (e instanceof Error) e.message = `${what}: ${e.message}`;
        throw e;
    }
}

/** The config of an account that is being made. */
function configOf(name: string): AccountFile {
    const file = converse.configOf(name);
    const raw = readObject(file, accountShape);
    if (!raw) throw new Error(`${file} is gone`);
    return raw;
}

async function register(name: string, jid: string, inviter: string): Promise<void> {
    // The last try may have died just after registering it, or the user did it.
    if (hasPassword(configOf(name), jid)) {
        const there = await converse.connected(name, { wait: 10_000 }).then(
            () => true,
            () => false,
        );
        // It joins the room as it starts, which it may not do until it's a member.
        await converse.stop(name).catch(() => {});
        if (there) return;
    }
    const invite = async () => {
        await converse.connected(inviter);
        const token = await converse.createInvite(inviter, jid.split('@')[0]);
        setMark(name, { token });
        return token;
    };
    const had = unfinishedAccounts().get(name)?.token;
    try {
        try {
            await converse.registerAccount(name, had ?? (await invite()));
        } catch (e) {
            if (!had || converse.conditionOf(e) !== 'invalid-token') throw e;
            await converse.registerAccount(name, await invite()); // It had expired.
        }
    } catch (e) {
        const said = messageOf(e);
        if (/unknown command/i.test(said)) throw new Error('this converse is too old to ask for invites; update it with: npm install -g @converse/cli');
        // ejabberd says these two only in words.
        if (/username is reserved/i.test(said))
            throw new StuckError(`${said} An invite for it that got lost is still valid, until the server lets it expire`, Date.now() + RESERVED_MS);
        if (converse.conditionOf(e) !== 'conflict' && !/user already exists/i.test(said)) throw e;
        throw new StuckError(
            "the server has that account already, and Kronik can't log in to it: its password isn't in your keyring, or is wrong. Put the right one there, or delete the account from the server",
        );
    }
}

/** Log a new account in. converse doesn't say why one can't, but if `other`, on the same server, can, it isn't the server. */
async function logIn(name: string, other: string): Promise<void> {
    try {
        await converse.connected(name);
    } catch (e) {
        if (!(e instanceof converse.LoginError)) throw e;
        await converse.connected(other);
        throw new StuckError(e.message);
    }
}

/**
 * Do what is left to do for a marked account whose config is there. Each step
 * can be done again. The mark stays: whoever called this removes it. False
 * when another process is at work on the account, or has finished it.
 */
async function finish(name: string, { owner, inviter }: Makers): Promise<boolean> {
    const mine = withLock(() => {
        const marks = unfinishedAccounts();
        // Without a mark, an agent may have it by now.
        if (!marks.has(name) || (inProgress(marks.get(name)) && marks.get(name)?.pid !== process.pid)) return false;
        setMark(name, { pid: process.pid });
        return true;
    });
    if (!mine) return false;
    let started = false;
    try {
        const raw = configOf(name);
        const jid = norm(raw.jid);
        if (!unfinishedAccounts().get(name)?.registered) {
            await step(`couldn't register ${jid}`, () => register(name, jid, inviter));
            setMark(name, { token: undefined, registered: true, stuck: undefined });
        }
        const room = norm(roomOf(raw));
        await step(`couldn't make ${jid} a member of ${room}`, async () => {
            await converse.connected(owner);
            if (!(await converse.addMember(owner, room, jid))) {
                throw new StuckError(`it is banned there; lift that with: converse rooms config set ${room} --unban ${jid} --account ${owner}`);
            }
        });
        setMark(name, { stuck: undefined }); // It isn't banned, or no longer.
        started = true;
        await step(`couldn't log ${jid} in`, () => logIn(name, inviter));
        await step(`couldn't approve ${raw.owner} for ${jid}`, () => converse.approveContact(name, norm(raw.owner)));
        return true;
    } catch (e) {
        if (started) await converse.stop(name).catch(() => {}); // No agent is to use it yet.
        setMark(name, { pid: undefined, ...(e instanceof StuckError && { stuck: e.until }) });
        throw e;
    }
}

function whatNext(name: string, e: unknown): string {
    if (e instanceof StuckError)
        return 'The next try makes another account instead, if "max_agents" allows. Once this one is fixed, run kronik setup again to finish it';
    if (unfinishedAccounts().get(name)?.registered) return 'Fix that and try again';
    return `Fix that and try again. Or register it yourself, with an invite if the server wants one, and try again to finish it: converse accounts register --account ${name} [--token <invite>]`;
}

/** Make one account, all but removing its mark. Returns its name. */
async function create({ config, ws }: Pick<Place, 'config' | 'ws'>): Promise<string> {
    const { name, makers } = withLock(() => {
        const accounts = converse.listAccounts();
        const next = choose({ config, ws, accounts });
        const makers = makersFor({ config, label: ws.label, accounts, jid: norm(next.config.jid) });
        setMark(next.name, { pid: process.pid });
        if (next.added.length) save(next.file, next.config);
        return { name: next.name, makers };
    });
    try {
        await finish(name, makers);
    } catch (e) {
        throw new Error(`${name}: ${messageOf(e)}. ${whatNext(name, e)}`);
    }
    return name;
}

/** The relay makes a new account's socket the next time it looks, and the agent uses it from its start. */
async function relayListens(name: string, { wait = RECONCILE_MS + 2_000 } = {}): Promise<void> {
    const relay = readState<number | null>('relay.pid', null);
    if (!relay || !processAlive(relay)) return;
    for (const end = Date.now() + wait; !existsSync(socketPath(name)) && Date.now() < end;) await new Promise((r) => setTimeout(r, 250));
}

/** Whether making accounts is up to us: not in a sandbox, or for an agent that has only a socket, or before setup. */
const mayCreate = (ws: ConfiguredWorkspace, accounts: Accounts) =>
    converse.agentAccounts(ws, accounts).length > 0 && !process.env.KRONIK_SOCKET && !process.env.CONVERSE_SOCKET;

/** Run `assign`, with the new account free only if no other is by now. Its mark stays unless it was given. */
function assignNew<T>(name: string, assign: () => T): T {
    try {
        return assign();
    } catch (e) {
        if (!(e instanceof NoAccountError)) throw e;
    }
    const mark = unfinishedAccounts().get(name);
    removeMark(name);
    try {
        return assign();
    } catch (e) {
        setMark(name, mark ?? {});
        throw e;
    }
}

/**
 * Run `assign(accounts)`, which gives an account to an agent that starts, and
 * if none is free, make one and run it again. What it returns names the
 * `account`. Returns { result, accounts }, with the accounts there are by
 * then. Throws NoAccountError when there is none and none could be made,
 * saying why.
 */
export async function withAccount<T extends { account: string } | null>(
    assign: (accounts: Accounts) => T,
    { config = loadConfig(), ws, accounts }: Omit<Place, 'config'> & { config?: Config },
): Promise<{ result: T; accounts: Accounts }> {
    try {
        return { result: assign(accounts), accounts };
    } catch (e) {
        if (!(e instanceof NoAccountError) || !mayCreate(ws, accounts)) throw e;
    }
    let name: string;
    try {
        name = await create({ config, ws });
    } catch (e) {
        throw new NoAccountError(`no XMPP account of "${ws.label}" is free, and Kronik couldn't make another: ${messageOf(e)}`);
    }
    accounts = converse.listAccounts();
    let result: T | undefined;
    try {
        result = withLock(() => assignNew(name, () => assign(accounts)));
    } finally {
        // Nobody uses the new one yet. While its mark is there, no agent can have it.
        if (result?.account !== name) {
            await converse.stop(name).catch(() => {});
            withLock(() => removeMark(name));
        }
    }
    if (result?.account === name) await relayListens(name);
    return { result, accounts };
}

/** What withAccount would make, for a dry run: the account's name, or null when it wouldn't try. Throws when it couldn't. */
export function nextAccount({ config, ws, accounts }: Place): string | null {
    if (!mayCreate(ws, accounts)) return null;
    const next = choose({ config, ws, accounts });
    makersFor({ config, label: ws.label, accounts, jid: norm(next.config.jid) });
    return next.name;
}

/**
 * Finish these marked accounts, for `kronik setup`. Returns { done, left, errors }:
 * the names finished, those that weren't, and why. Goes on past an account
 * that is stuck, and stops at any other failure, since the rest would fail too.
 */
export async function finishAccounts(names: readonly string[], makers: Makers): Promise<{ done: string[]; left: string[]; errors: string[] }> {
    const done: string[] = [];
    const left: string[] = [];
    const errors: string[] = [];
    for (const name of names) {
        try {
            if (!(await finish(name, makers))) continue; // An agent that is starting gets it.
            await converse.stop(name).catch(() => {}); // While no agent can have it.
            withLock(() => removeMark(name));
            done.push(name);
        } catch (e) {
            errors.push(`${name}: ${messageOf(e)}`);
            if (!(e instanceof StuckError)) {
                left.push(...names.slice(names.indexOf(name)));
                break;
            }
            left.push(name);
        }
    }
    return { done, left, errors };
}
