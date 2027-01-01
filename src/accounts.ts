// Which XMPP account the agent in each seat has (see host.ts): one record per
// seat, agents/<key>.json: { account, at, exited, pid, host }, with `at` when an
// agent last started or exited there, in ms, `exited` true if it was an exit,
// `pid` the process `kronik sandbox` became, if that started it, `unsandboxedPid`
// that of an agent in no sandbox (see sandboxedIn), each with its start (see
// startOf), as pids are used again, and `host` the name of the seat's host, which
// alone says what has become of the agent. A record without one is from when
// there was only Herdr.
//
// A seat gets an account when an agent starts in it, and keeps it until it
// closes, so that an agent started there again has the same name. When no
// account is free, that of a seat whose agent has gone is taken, but never one
// whose host can't be reached. Nothing here depends on a title, which is the
// user's to change.
//
// Everything that writes these records holds one lock, so no two seats ever
// have the same account.

import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HostUnreachableError, type Seat } from './host.js';
import { hostNamed, hostNameOf, survey, type Survey } from './hosts.js';
import * as converse from './converse.js';
import {
    loadConfig,
    noRoom,
    stateDir,
    workspaceSettings,
    readState,
    writeState,
    recordFile,
    readRecords,
    removeRecord,
    type Config,
    type ConfiguredWorkspace,
} from './config.js';
import { codeOf } from './json.js';
import { runOf } from './runs.js';
import { harnessAbove, processes, startOf, type Process } from './processes.js';

/** What is kept of a seat's account. */
interface SeatRecord {
    account: string;
    /** When an agent last started or exited there, in ms. */
    at: number;
    exited?: boolean;
    pid?: number;
    pidStart?: string;
    unsandboxedPid?: number;
    unsandboxedStart?: string;
    host?: string;
}
type Entry = [key: string, record: SeatRecord];

type Accounts = readonly converse.Account[];

interface PickOptions {
    /** The name of the seat's host. */
    host: string;
    ws: ConfiguredWorkspace;
    accounts: Accounts;
    /** This account or none. */
    only?: string | null;
    now?: number;
}

/** A seat whose agent got no account. */
export interface Refused {
    seat: Seat;
    error: NoAccountError | UnusableAccountError;
    /** The one its agent still runs as, though it can't be used as things are. */
    account: string | null;
}

/** Every account of the workspace has an agent, running or starting, or there are none. */
export class NoAccountError extends Error {}

/** The account a seat has can't be an agent's any more. */
export class UnusableAccountError extends Error {}

/** Whether an account is free can't be told, as the host of its agent can't be reached. Not a NoAccountError, for which another account would be made. */
export class OutOfReachError extends Error {}

/** The one account asked for has a running agent. */
export class AccountBusyError extends Error {}

const AGENTS = 'agents';
/** The records of accounts that aren't finished, which no agent gets (see new-accounts.js). */
export const UNFINISHED = 'unfinished';
// An agent takes a while to start before its host shows it, so an account just
// given isn't taken back, nor a reservation dropped, for this long.
export const GRACE_MS = 2 * 60_000;

export const processAlive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return codeOf(e) === 'EPERM';
    }
};

/** Create `path` holding this process's pid, whole or not at all. Whether it was free. */
function claim(path: string): boolean {
    const mine = `${path}.${process.pid}`;
    writeFileSync(mine, String(process.pid));
    try {
        linkSync(mine, path);
        return true;
    } catch (e) {
        if (codeOf(e) === 'EEXIST') return false;
        throw e;
    } finally {
        rmSync(mine, { force: true });
    }
}

const holder = (path: string) => {
    try {
        return Number(readFileSync(path, 'utf8'));
    } catch {
        return null; // Just let go.
    }
};

let held = false;

/** Run `fn` while no other process is in here. It must not be async. */
export function withLock<T>(fn: () => T, { wait = 15_000 } = {}): T {
    if (held) return fn();
    mkdirSync(stateDir(), { recursive: true });
    const lock = join(stateDir(), 'tabs.lock');
    const breaking = `${lock}.break`;
    for (const end = Date.now() + wait; !claim(lock);) {
        const pid = holder(lock);
        // One process at a time removes a dead one's lock, and looks again
        // first: another may have done so, and have the lock itself by now.
        if (pid && !processAlive(pid) && claim(breaking)) {
            try {
                if (holder(lock) === pid) rmSync(lock, { force: true });
            } finally {
                rmSync(breaking, { force: true });
            }
            continue;
        }
        if (Date.now() >= end) throw new Error(`another kronik process (pid ${pid ?? 'unknown'}) keeps ${lock}; if none is running, remove it and ${breaking}`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    held = true;
    try {
        return fn();
    } finally {
        held = false;
        rmSync(lock, { force: true });
    }
}

// An agent that was started without Kronik runs already, too late to give it one.
const MAKES = 'start the agent with `kronik sandbox` or `kronik handoff`, which make an account';

const isReservation = (id: string) => id.startsWith('reserved-');
const recordOf = (key: string) => readState<SeatRecord | null>(recordFile(AGENTS, key), null);
const records = () => readRecords<SeatRecord>(AGENTS).filter((e): e is Entry => typeof e[1]?.account === 'string');
const write = (key: string, { account, at, exited, ...agent }: SeatRecord & { host: string }) =>
    writeState(recordFile(AGENTS, key), { account, at, ...(exited && { exited }), ...agent });

/** What a record says of processes that still run. */
function liveIn(r: SeatRecord | null): Pick<SeatRecord, 'pid' | 'pidStart' | 'unsandboxedPid' | 'unsandboxedStart'> {
    const { pidStart, unsandboxedPid, unsandboxedStart } = r ?? {};
    const pid = livePid(r);
    const outside = unsandboxedPid && startOf(unsandboxedPid) === unsandboxedStart;
    return { ...(pid && { pid, pidStart }), ...(outside && { unsandboxedPid, unsandboxedStart }) };
}

/** What is kept of an account that isn't finished (see new-accounts.js). */
export interface UnfinishedMark {
    pid?: number;
    at?: number;
    token?: string;
    registered?: boolean;
    stuck?: boolean | number;
}

/** The accounts that aren't finished, by name, with their marks. */
export const unfinishedAccounts = (): Map<string, UnfinishedMark | null> => new Map(readRecords<UnfinishedMark>(UNFINISHED));

/** The seats of a host that have an account, by their keys. */
export const seatsWithAccounts = (host: string): [key: string, record: { account: string }][] =>
    records().filter(([key, r]) => !isReservation(key) && hostNameOf(r) === host);

/** The accounts of the agents whose host can't be reached, which may still run: not of those that exited before, unless another has begun a run there since. */
export const accountsOutOfReach = (now: Survey): string[] =>
    records()
        .filter(([, r]) => (!r.exited || runOf(r.account) !== null) && now.unreachable(hostNameOf(r)))
        .map(([, r]) => r.account);

/** Whether a seat has an account, of whatever workspace. */
export const hasAccount = (key: string): boolean => typeof recordOf(key)?.account === 'string';

/**
 * The account recorded for a seat, or null when it isn't one of `ws`, the
 * seat's workspace. One whose config can't be read may be, and so may any for
 * an agent that sees no accounts. One without a usable nick isn't, as there is
 * no name to reach its agent by.
 */
export function accountAt(key: string, ws: Pick<ConfiguredWorkspace, 'room'>, accounts: Accounts): string | null {
    const account = recordOf(key)?.account;
    if (typeof account !== 'string') return null;
    return !accounts.length || ['agent', 'unreadable'].includes(converse.accountRole(ws, account, accounts) ?? '') ? account : null;
}

/**
 * Throw when the account of the agent that runs in a seat has lost its mode or
 * nick: the agent still has it, so the seat mustn't get another.
 */
function checkUsable(key: string, ws: ConfiguredWorkspace, accounts: Accounts, now: number): void {
    const record = recordOf(key);
    if (typeof record?.account !== 'string') return;
    const { account, at, exited } = record;
    if (exited || converse.accountRole(ws, account, accounts) !== 'unset') return;
    const all = survey();
    const unreachable = all.unreachable(hostNameOf(record));
    if (unreachable) throw outOfReach([key, record], all);
    const seat = all.seats.get(key);
    if (!seat || !(seat.agent || now - at < GRACE_MS || hasUnseenAgent(seat, { now }))) return;
    const file = accounts.find((a) => a.name === account)?.config;
    throw new UnusableAccountError(`its XMPP account ${account} can't be used: set "mode" to "bot" and "nick" to a name of 3 to 8 letters, a to z, in ${file}`);
}

/** The key of the seat that has an account, or null. */
export const keyOfAccount = (account: string): string | null => records().find(([, r]) => r.account === account)?.[0] ?? null;

/** The name of the host of the seat that has an account, or null. */
export function hostOfAccount(account: string): string | null {
    const [key, record] = records().find(([, r]) => r.account === account) ?? [];
    return key && record && !isReservation(key) ? hostNameOf(record) : null;
}

/** The seat that has an account, as its host sees it, or null. Throws when that can't be reached. */
export function seatOfAccount(account: string): Seat | null {
    const [key, record] = records().find(([, r]) => r.account === account) ?? [];
    if (!key || !record || isReservation(key)) return null;
    return (
        hostNamed(hostNameOf(record))
            .seats()
            .seats.find((s) => s.key === key) ?? null
    );
}

type Use = 'running' | 'starting' | 'idle' | 'closed' | 'unknown';

/**
 * What a record's account is doing, by the seats its host has: 'running' or
 * 'starting' an agent, 'idle' in a seat with none, 'closed' with its seat, or
 * 'unknown' when its host can't be reached. The list says which seats closed,
 * since a host may send no event for one.
 */
function accountUse(now: number, all: Survey): (entry: Entry) => Use {
    return ([key, r]) => {
        const { at, exited } = r;
        const host = hostNameOf(r);
        const seat = all.seats.get(key);
        if (!isReservation(key)) {
            if (all.unreachable(host)) return 'unknown';
            // Its seat may only have another key by now, with the agent in it
            // running as the account.
            if (!seat && livePid(r)) return 'running';
            if (!seat && all.complete(host)) return 'closed';
        }
        if (seat?.agent) return 'running';
        if (!exited && now - at < GRACE_MS) return 'starting';
        const unseen = seat ? unseenAgent(seat, now) : false;
        return unseen === null ? 'unknown' : unseen ? 'running' : 'idle';
    };
}

/**
 * Whether a seat has an agent that its host doesn't show: one that is still
 * starting, or that the host doesn't know or its launcher hides. Its run hasn't
 * ended then, or the process `kronik sandbox` became is alive, and it began
 * just now or something runs in the seat. True too when its host stopped
 * answering, as it may have one.
 */
export const hasUnseenAgent = (seat: Pick<Seat, 'key' | 'agent'>, { now = Date.now() } = {}): boolean => unseenAgent(seat, now) !== false;

/** The same, or null when its host stopped answering. */
function unseenAgent({ key, agent }: Pick<Seat, 'key' | 'agent'>, now: number): boolean | null {
    const r = recordOf(key);
    if (!r || agent) return false;
    const run = runOf(r.account);
    const inRun = run?.key === key;
    if (inRun && now - run.since < GRACE_MS) return true;
    if (!inRun && (r.exited || !livePid(r))) return false;
    try {
        return hostNamed(hostNameOf(r)).busy(key);
    } catch (e) {
        if (e instanceof HostUnreachableError) return null;
        throw e;
    }
}

/** The pid of a record, if that process still runs. */
const livePid = (r: SeatRecord | null) => (r?.pid && processAlive(r.pid) && (!r.pidStart || startOf(r.pid) === r.pidStart) ? r.pid : undefined);

/**
 * The account to give a seat: its own, else the first free one, else that of
 * a seat that closed, else of the seat with no agent that has been unused the
 * longest. Changes nothing. `from` is the seat it's taken from, if any. With
 * `only`, that account or none: throws AccountBusyError if an agent uses it.
 */
export function pickAccount(key: string | null, { ws, accounts, only, now = Date.now() }: Omit<PickOptions, 'host'>): { account: string; from: string | null } {
    if (!ws.room) throw new NoAccountError(noRoom(ws.label));
    if (key && !only) checkUsable(key, ws, accounts, now);
    const own = key && accountAt(key, ws, accounts);
    // Throws, saying why, rather than give the seat's agent another name.
    if (own && (!only || only === own) && converse.accountRole(ws, own, accounts) === 'unreadable') converse.accountConfig(own, accounts);
    const unfinished = unfinishedAccounts();
    const every = converse.agentAccounts(ws, accounts);
    const all = every.filter((a) => !unfinished.has(a));
    if (own && all.includes(own) && (!only || own === only)) return { account: own, from: null };
    if (only) {
        if (unfinished.has(only)) throw new Error(`the XMPP account ${only} isn't registered yet; run kronik setup again to finish it`);
        const record = records().find(([, r]) => r.account === only);
        const there = survey();
        const use = record && accountUse(now, there)(record);
        if (use === 'unknown') throw outOfReach(record!, there);
        if (use === 'running' || use === 'starting') {
            throw new AccountBusyError(`${only}, whose worktree that is, has an agent running, or one that started in the last ${GRACE_MS / 60_000} minutes`);
        }
        return { account: only, from: record?.[0] ?? null };
    }
    if (every.length && !all.length) throw new NoAccountError(`no XMPP account of "${ws.label}" is registered yet; ${MAKES}`);
    if (!all.length)
        throw new NoAccountError(
            `workspace "${ws.label}" has no agents' accounts in ${ws.room}; set it up with: kronik setup "${ws.label}" --room <jid> --agents <n>`,
        );
    const taken = records().filter(([, r]) => all.includes(r.account));
    const free = all.find((a) => !taken.some(([, r]) => r.account === a));
    if (free) return { account: free, from: null };
    const there = survey();
    const by = Object.groupBy(
        taken.sort(([, a], [, b]) => a.at - b.at),
        accountUse(now, there),
    );
    const [from, record] = by.closed?.[0] ?? by.idle?.[0] ?? [null, null];
    if (record) return { account: record.account, from };
    if (by.unknown) throw outOfReach(by.unknown[0], there);
    if (by.starting) {
        const seat = by.starting.map(([key]) => there.seats.get(key)).find((s) => s !== undefined);
        const where = (seat && titleAt(seat)) ?? 'a new tab';
        throw new NoAccountError(`no XMPP account of "${ws.label}" is free: an agent just started in ${where}; try again in two minutes`);
    }
    throw new NoAccountError(`each of the ${all.length} XMPP accounts of "${ws.label}" has a running agent; close one, or ${MAKES}`);
}

/** The title of a seat's view, quoted, or null when that can't be told, such as when it just closed. */
export function titleAt(seat: Seat): string | null {
    try {
        return `"${hostNamed(seat.host).viewOf(seat).title}"`;
    } catch {
        return null;
    }
}

const outOfReach = ([, r]: Entry, all: Survey): Error =>
    new OutOfReachError(
        `can't tell whether the agent that has the XMPP account ${r.account} still runs: ${all.unreachable(hostNameOf(r))?.message ?? 'its host stopped answering'}`,
    );

/**
 * Give a seat an account, for an agent that starts there. Asking again gives
 * the same one. Throws NoAccountError when every account has an agent.
 */
export function assignAccount(key: string, { host, ws, accounts, only, now = Date.now() }: PickOptions): string {
    return withLock(() => {
        return assign(key, { host, ws, accounts, only, now });
    });
}

/**
 * The same for an agent that the process `pid` is about to become in the seat.
 * Not noted as a run (see runs.js), which nothing would end if it fails to start.
 */
export function startAt(key: string, { host, ws, accounts, only, pid, now = Date.now() }: PickOptions & { pid: number }): string {
    return withLock(() => {
        const last = recordOf(key);
        const account = assign(key, { host, ws, accounts, only, pid, now });
        // A handoff that launched this in the seat knows its start by `at`, and
        // frees the account at once if the agent fails to start (see noteExited).
        const run = runOf(account);
        const launched = last?.account === account && !last.exited && now - last.at < GRACE_MS && run?.key === key;
        if (launched) write(key, { ...recordOf(key), account, at: last.at, host });
        return account;
    });
}

/** Call it with the lock. */
function assign(key: string, { host, ws, accounts, only, pid, now }: PickOptions & { pid?: number; now: number }): string {
    const { account, from } = pickAccount(key, { ws, accounts, only, now });
    const was = recordOf(key);
    if (from) removeRecord(AGENTS, from);
    // One in no sandbox may itself have started `pid`, and go on after it.
    const live = liveIn(was?.account === account ? was : null);
    write(key, { account, at: now, ...live, ...(pid && { pid, pidStart: startOf(pid) ?? undefined }), host });
    return account;
}

let reservations = 0;

/**
 * An account for a seat that isn't there yet: { account, give, release }.
 * `give(key)` makes it that seat's, and `release()` frees it if it wasn't.
 */
export function reserveAccount(opts: PickOptions): { account: string; give: (key: string) => void; release: () => void } {
    const reserved = `reserved-${process.pid}-${++reservations}`;
    const account = assignAccount(reserved, opts);
    const move = (key: string | null) =>
        withLock(() => {
            // Given to another since, if this took longer than the grace.
            const mine = recordOf(reserved)?.account === account;
            if (mine) removeRecord(AGENTS, reserved);
            if (!key) return;
            if (!mine && keyOfAccount(account) !== null) throw new Error(`the account ${account} was given to another pane meanwhile; try again`);
            write(key, { account, at: Date.now(), host: opts.host });
        });
    return { account, give: move, release: () => move(null) };
}

/**
 * An agent exited from a seat: its account has been unused since now, and
 * another seat may take it. With `startedAt`, only if that start, given to
 * assignAccount as `now`, is still the seat's last.
 */
export function noteExited(key: string, { startedAt }: { startedAt?: number } = {}): void {
    withLock(() => {
        const r = recordOf(key);
        if (r && (startedAt === undefined || r.at === startedAt)) write(key, { account: r.account, at: Date.now(), exited: true, host: hostNameOf(r) });
    });
}

/**
 * An agent starts, or runs, in a seat that was seen to have `account`: hold
 * the account for it, until its host shows the agent. False if the seat has lost it.
 */
export function holdAccount(key: string, account: string, { now = Date.now() } = {}): boolean {
    const holds = (r: SeatRecord | null) => r?.account === account && !r.exited && now - r.at < GRACE_MS && (!r.pid || processAlive(r.pid));
    if (holds(recordOf(key))) return true;
    return withLock(() => {
        const r = recordOf(key);
        if (r?.account !== account) return false;
        write(key, { account, at: now, ...liveIn(r), host: hostNameOf(r) });
        return true;
    });
}

/**
 * Note the process of the agent in a seat, if it runs this very command and so
 * is in no sandbox. That takes writing Kronik's state, which a sandboxed agent
 * can't do, and whoever can might as well type into any agent's session. A
 * command that the user or a launcher runs there notes nothing. `root` is what the
 * host says all in the seat descends from (see rootPid in host.ts).
 */
export function noteUnsandboxed(key: string, account: string, root: number | null): void {
    const unsandboxedPid = root === null ? null : harnessAbove(process.pid, root, processes());
    const unsandboxedStart = unsandboxedPid && startOf(unsandboxedPid);
    if (!unsandboxedPid || !unsandboxedStart) return;
    const was = recordOf(key);
    if (was?.unsandboxedPid === unsandboxedPid && was.unsandboxedStart === unsandboxedStart) return;
    withLock(() => {
        const r = recordOf(key);
        if (r?.account === account) write(key, { ...r, host: hostNameOf(r), unsandboxedPid, unsandboxedStart });
    });
}

/** Whether an agent is sandboxed, or null when Kronik doesn't know. */
export type Sandboxed = boolean | null;

/**
 * Whether the agent in a seat is sandboxed, or null when that isn't known: it
 * runs under a launcher of the user's, say, has run no `kronik` command yet, or
 * is suspended, so that another may run in front of it. With `at`, in ms,
 * whether the one that ran there then was: one from before this agent may have
 * been sandboxed. Throws when the processes can't be listed.
 */
export function sandboxedIn(key: string, { at, all = processes() }: { at?: number; all?: ReadonlyMap<number, Process> } = {}): Sandboxed {
    const r = recordOf(key);
    if (!r || r.exited) return null;
    const known = (pid?: number, start?: string) => (pid && start && startOf(pid) === start ? all.get(pid) : undefined);
    const inside = known(r.pid, r.pidStart);
    const outside = known(r.unsandboxedPid, r.unsandboxedStart);
    // With both, one started the other, unless the one outside is suspended.
    if (inside) return inside.stopped || (outside && !outside.stopped) ? null : true;
    if (!outside || outside.stopped) return null;
    return at === undefined || at >= outside.since ? false : null;
}

/**
 * Whether the seat with this key, which its host no longer lists, only has
 * another key by now, with its agent in it. One that `kronik sandbox` started still
 * runs as the account, which its environment and mounts name, so the account
 * stays taken under the old key until that process ends.
 */
export function movedWithAgent(key: string): boolean {
    const r = recordOf(key);
    if (!r || !livePid(r)) return false;
    try {
        // Found by its old key too. If not it closed, and the process is about to end.
        return hostNamed(hostNameOf(r)).seat(key) !== null;
    } catch (e) {
        if (e instanceof HostUnreachableError) return true; // It may, and the process still runs.
        throw e;
    }
}

/** Free the accounts of the seats in `gone`, a set of keys, which closed, and those of dead reservations. */
export function freeSeats(gone: ReadonlySet<string>, { now = Date.now() } = {}): void {
    const free = ([id, r]: [string, SeatRecord | null]) => gone.has(id) || (isReservation(id) && now - (r?.at ?? 0) >= GRACE_MS);
    if (!readRecords<SeatRecord>(AGENTS).some(free)) return;
    withLock(() => {
        for (const [id] of readRecords<SeatRecord>(AGENTS).filter(free)) removeRecord(AGENTS, id);
    });
}

/**
 * Give an account to every seat of the configured workspaces that its host
 * shows an agent in and that has none, however the agent was started. Returns
 * the seats that got none. Those of a host that can't be reached are left out.
 */
export function assignRunning({
    config = loadConfig(),
    accounts = converse.listAccounts(),
    now = survey(),
}: { config?: Config; accounts?: Accounts; now?: Survey } = {}): Refused[] {
    const refused: Refused[] = [];
    for (const { seat, workspace } of runningIn(config, now)) {
        const ws = workspaceSettings(config, workspace);
        const own = accountAt(seat.key, ws, accounts);
        if (own && accounts.some((a) => a.name === own)) continue;
        try {
            assignAccount(seat.key, { host: seat.host, ws, accounts });
        } catch (error) {
            if (!(error instanceof NoAccountError || error instanceof UnusableAccountError || error instanceof OutOfReachError)) throw error;
            const was = recordOf(seat.key);
            refused.push({ seat, error, account: (!was?.exited && was?.account) || null });
        }
    }
    return refused;
}

/** The seats in which their host shows an agent, each with the key of its workspace in the config. */
export function runningIn(config: Config, now: Survey): { seat: Seat; workspace: string }[] {
    const workspaces = now.workspaces(config);
    return [...now.seats.values()].flatMap((seat) => {
        const workspace = seat.agent ? workspaces.get(seat.key) : undefined;
        return workspace === undefined ? [] : [{ seat, workspace }];
    });
}
