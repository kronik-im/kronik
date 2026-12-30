// Which XMPP account the agent in each Herdr pane has: one record per pane,
// agents/<pane id>.json: { account, at, exited, pid }, with `at` when an agent
// last started or exited there, in ms, `exited` true if it was an exit, and
// `pid` the process `kronik sandbox` became, if that started it. Herdr keeps a
// pane's id across its own restarts, and uses none twice. A pane moved to
// another workspace gets a new one, but Herdr still finds it by the old one.
//
// A pane gets an account when an agent starts in it, and keeps it until it
// closes, so that an agent started there again has the same name. When no
// account is free, that of a pane whose agent has gone is taken. Nothing here
// depends on a tab's title, which is the user's to change.
//
// An agent outside Herdr has no pane. Its record goes by the process that
// `kronik sandbox` became, agents/process-<pid>.json, and counts for as long as
// that runs. `started` tells it from a later process with the same pid. Herdr
// knows nothing of these, so what goes by its list of panes leaves them alone.
// Nor is Herdr asked anything for such an agent: see useOnRecord.
//
// Everything that writes these records holds one lock, so no two panes ever
// have the same account.

import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { loadConfig, noRoom, stateDir, readState, writeState, recordFile, readRecords, removeRecord, type Config, type ConfiguredWorkspace } from './config.js';
import { workspaceConfig } from './workspace.js';
import { codeOf } from './json.js';
import { runOf } from './runs.js';

/** What is kept of a pane's account. */
interface PaneRecord {
    account: string;
    /** When an agent last started or exited there, in ms. */
    at: number;
    exited?: boolean;
    pid?: number;
    /** When that process started, from processStart, if that is known. */
    started?: string;
}
/** `id` is a pane's, a reservation's or a process's. */
type Entry = [id: string, record: PaneRecord];

type Accounts = readonly converse.Account[];

interface PickOptions {
    ws: ConfiguredWorkspace;
    accounts: Accounts;
    /** This account or none. */
    only?: string | null;
    now?: number;
}

/** A pane whose agent got no account. */
export interface Refused {
    pane: herdr.Pane;
    tab: herdr.Tab;
    error: NoAccountError | UnusableAccountError;
    /** The one its agent still runs as, though it can't be used as things are. */
    account: string | null;
}

/** Every account of the workspace has an agent, running or starting, or there are none. */
export class NoAccountError extends Error {}

/** The account a pane has can't be an agent's any more. */
export class UnusableAccountError extends Error {}

/** The one account asked for has a running agent. */
export class AccountBusyError extends Error {}

const AGENTS = 'agents';
/** The records of accounts that aren't finished, which no agent gets (see new-accounts.js). */
export const UNFINISHED = 'unfinished';
// An agent takes a while to start before Herdr shows it, so an account just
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

/**
 * When a process started, as text that no other process with its pid has, or
 * null when it has ended or there is no /proc to tell. One that has ended but
 * that its parent hasn't noticed yet still has its pid.
 */
export function processStart(pid: number): string | null {
    try {
        // After the command's name, which may hold anything: the state, and 19 fields on, the start.
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        // In ticks since the system booted.
        return ['Z', 'X'].includes(after[0]) ? null : `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()} ${after[19]}`;
    } catch {
        return null;
    }
}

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
const PROCESS = 'process-';
/** Whether a record is that of an agent outside Herdr. */
const isProcess = (id: string) => id.startsWith(PROCESS);
const recordOf = (paneId: string) => readState<PaneRecord | null>(recordFile(AGENTS, paneId), null);
/** Whether a record is left over from an agent outside Herdr that has ended. */
const isOver = ([id, r]: [string, PaneRecord | null]) => isProcess(id) && !livePid(r);
/** The records that count. */
const records = () => readRecords<PaneRecord>(AGENTS).filter((e): e is Entry => typeof e[1]?.account === 'string' && !isOver(e));
const write = (id: string, { account, at, exited, pid }: Omit<PaneRecord, 'started'>) => {
    const started = pid && processStart(pid);
    writeState(recordFile(AGENTS, id), { account, at, ...(exited && { exited }), ...(pid && { pid }), ...(started && { started }) });
};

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

/** The panes that have an account, by their ids. */
export const panesWithAccounts = (): [paneId: string, record: { account: string }][] => records().filter(([id]) => !isReservation(id) && !isProcess(id));

/** Whether a pane has an account, of whatever workspace. */
export const hasAccount = (paneId: string): boolean => typeof recordOf(paneId)?.account === 'string';

/**
 * The account recorded for a pane, or null when it isn't one of `ws`, the
 * pane's workspace. One whose config can't be read may be, and so may any for
 * an agent that sees no accounts. One without a usable nick isn't, as there is
 * no name to reach its agent by.
 */
export function accountOfPane(paneId: string, ws: Pick<ConfiguredWorkspace, 'room'>, accounts: Accounts): string | null {
    const account = recordOf(paneId)?.account;
    if (typeof account !== 'string') return null;
    return !accounts.length || ['agent', 'unreadable'].includes(converse.accountRole(ws, account, accounts) ?? '') ? account : null;
}

/**
 * Throw when the account of the agent that runs in a pane has lost its mode or
 * nick: the agent still has it, so the pane mustn't get another.
 */
function checkUsable(paneId: string, ws: ConfiguredWorkspace, accounts: Accounts, now: number): void {
    const record = recordOf(paneId);
    if (typeof record?.account !== 'string') return;
    const { account, at, exited } = record;
    if (exited || converse.accountRole(ws, account, accounts) !== 'unset') return;
    const pane = herdr.listPanes().find((p) => p.pane_id === paneId);
    if (!pane || !(pane.agent || now - at < GRACE_MS || hasUnseenAgent(pane, { now }))) return;
    const file = accounts.find((a) => a.name === account)?.config;
    throw new UnusableAccountError(`its XMPP account ${account} can't be used: set "mode" to "bot" and "nick" to a name of 3 to 8 letters, a to z, in ${file}`);
}

/** What has an account: the id of a pane, or of an agent outside Herdr or a reservation. Null when it's free. */
export const holderOf = (account: string): string | null => records().find(([, r]) => r.account === account)?.[0] ?? null;

/** The id of the pane that has an account, or null. */
export const paneOfAccount = (account: string): string | null => panesWithAccounts().find(([, r]) => r.account === account)?.[0] ?? null;

/** Whether an agent outside Herdr runs as an account. */
export const runsOutside = (account: string): boolean => isProcess(holderOf(account) ?? '');

type Use = 'running' | 'starting' | 'idle' | 'closed';

/**
 * What a record's account is doing, by Herdr's panes: 'running' or 'starting'
 * an agent, 'idle' in a pane with none, or 'closed' with its pane. Herdr's
 * list says which panes closed, since it sends no event for one whose shell
 * exited.
 */
function useInHerdr(now: number): (entry: Entry) => Use {
    const panes = new Map(herdr.listPanes().map((p) => [p.pane_id, p]));
    return ([id, r]) => {
        if (isProcess(id)) return 'running';
        const { at, exited } = r;
        const pane = panes.get(id);
        // No panes at all: Herdr may not have restored them. And an agent whose
        // pane moved to another workspace still runs as the account.
        if (!pane && panes.size && !isReservation(id)) return livePid(r) ? 'running' : 'closed';
        if (pane?.agent) return 'running';
        if (!exited && now - at < GRACE_MS) return 'starting';
        return pane && hasUnseenAgent(pane, { now }) ? 'running' : 'idle';
    };
}

/**
 * The same for an agent that starts outside Herdr, which asks Herdr nothing. An
 * agent in a pane is known by its process or its run (see runs.js). Where
 * neither says that it has gone, it counts as running: an account that is
 * passed over can be replaced, but two agents must never have the same.
 */
const useOnRecord =
    (now: number) =>
    ([id, r]: Entry): Use => {
        if (livePid(r)) return 'running';
        if (!r.exited && now - r.at < GRACE_MS) return 'starting';
        // An exit takes the pid off the record, and so does a later agent in the
        // pane, so one that died lost its pane, or Herdr.
        if (isReservation(id) || r.pid) return 'idle';
        // One started again by hand is in a run, though its record still has the last exit.
        return r.exited && runOf(r.account)?.pane !== id ? 'idle' : 'running';
    };

/**
 * Whether a pane, as Herdr lists it, has an agent that Herdr doesn't show: one
 * that is still starting, or that Herdr doesn't know or its launcher hides.
 * Its run hasn't ended then, or the process `kronik sandbox` became is alive,
 * and it began just now or the pane isn't back at the shell's prompt.
 */
export function hasUnseenAgent(pane: Pick<herdr.Pane, 'pane_id' | 'agent'>, { now = Date.now() } = {}): boolean {
    const r = recordOf(pane.pane_id);
    if (!r || pane.agent) return false;
    const run = runOf(r.account);
    const inRun = run?.pane === pane.pane_id;
    if (inRun && now - run.since < GRACE_MS) return true;
    if (!inRun && (r.exited || !livePid(r))) return false;
    return busy(pane);
}

/** The pid of a record, if that process still runs, and the pid isn't another's by now. */
const livePid = (r: PaneRecord | null) => (r?.pid && processAlive(r.pid) && (!r.started || processStart(r.pid) === r.started) ? r.pid : undefined);

/**
 * The account to give a pane, or an agent outside Herdr: its own, else the
 * first free one, else that of a pane that closed, else of the pane with no
 * agent that has been unused the longest. `id` is that of its record. Changes
 * nothing. `from` is the record it's taken from, if any. With `only`, that
 * account or none: throws AccountBusyError if an agent uses it.
 */
export function pickAccount(id: string | null, { ws, accounts, only, now = Date.now() }: PickOptions): { account: string; from: string | null } {
    if (!ws.room) throw new NoAccountError(noRoom(ws.label));
    if (id && !only) checkUsable(id, ws, accounts, now);
    const own = id && accountOfPane(id, ws, accounts);
    const outside = isProcess(id ?? '');
    const accountUse = outside ? useOnRecord : useInHerdr;
    // Throws, saying why, rather than give the pane's agent another name.
    if (own && (!only || only === own) && converse.accountRole(ws, own, accounts) === 'unreadable') converse.accountConfig(own, accounts);
    const unfinished = unfinishedAccounts();
    const every = converse.agentAccounts(ws, accounts);
    const all = every.filter((a) => !unfinished.has(a));
    if (own && all.includes(own) && (!only || own === only)) return { account: own, from: null };
    if (only) {
        if (unfinished.has(only)) throw new Error(`the XMPP account ${only} isn't registered yet; run kronik setup again to finish it`);
        const record = records().find(([, r]) => r.account === only);
        if (record && ['running', 'starting'].includes(accountUse(now)(record))) {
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
    const by = Object.groupBy(
        taken.sort(([, a], [, b]) => a.at - b.at),
        accountUse(now),
    );
    const [from, record] = by.closed?.[0] ?? by.idle?.[0] ?? [null, null];
    if (record) return { account: record.account, from };
    const { starting } = by;
    if (starting && outside) throw new NoAccountError(`no XMPP account of "${ws.label}" is free: an agent just started; try again in two minutes`);
    if (starting) {
        const pane = herdr.listPanes().find((p) => starting.some(([id]) => id === p.pane_id));
        const tab = pane && herdr.listTabs().find((t) => t.tab_id === pane.tab_id);
        throw new NoAccountError(
            `no XMPP account of "${ws.label}" is free: an agent just started in ${tab ? `"${tab.label}"` : 'a new tab'}; try again in two minutes`,
        );
    }
    throw new NoAccountError(`each of the ${all.length} XMPP accounts of "${ws.label}" has a running agent; close one, or ${MAKES}`);
}

/**
 * Give a pane an account, for an agent that starts there. Asking again gives
 * the same one. Throws NoAccountError when every account has an agent.
 */
export function assignAccount(paneId: string, { ws, accounts, only, now = Date.now() }: PickOptions): string {
    return withLock(() => {
        return assign(paneId, { ws, accounts, only, now });
    });
}

/**
 * The same for an agent that the process `pid` is about to become in the pane.
 * Not noted as a run (see runs.js), which nothing would end if it fails to start.
 */
export function startInPane(paneId: string, { ws, accounts, only, pid, now = Date.now() }: PickOptions & { pid: number }): string {
    return withLock(() => {
        const last = recordOf(paneId);
        const account = assign(paneId, { ws, accounts, only, pid, now });
        // A handoff that launched this in the pane knows its start by `at`, and
        // frees the account at once if the agent fails to start (see noteExited).
        const run = runOf(account);
        const launched = last?.account === account && !last.exited && now - last.at < GRACE_MS && run?.pane === paneId;
        if (launched) write(paneId, { account, at: last.at, pid });
        return account;
    });
}

/**
 * Give an account to the agent that the process `pid` is about to become
 * outside Herdr, for as long as that runs.
 */
export function startOutside({ pid, now = Date.now(), ...opts }: PickOptions & { pid: number }): string {
    return withLock(() => {
        // An earlier process with this pid may have left the record we are about to use.
        for (const [id] of readRecords<PaneRecord>(AGENTS).filter(isOver)) removeRecord(AGENTS, id);
        return assign(`${PROCESS}${pid}`, { ...opts, pid, now });
    });
}

/** Call it with the lock. */
function assign(id: string, { ws, accounts, only, pid, now }: PickOptions & { pid?: number; now: number }): string {
    const { account, from } = pickAccount(id, { ws, accounts, only, now });
    const was = recordOf(id);
    if (from) removeRecord(AGENTS, from);
    write(id, { account, at: now, pid: pid ?? (was?.account === account ? livePid(was) : undefined) });
    return account;
}

let reservations = 0;

/**
 * An account for a pane that isn't open yet: { account, give, release }.
 * `give(paneId)` makes it that pane's, and `release()` frees it if it wasn't.
 */
export function reserveAccount(opts: PickOptions): { account: string; give: (paneId: string) => void; release: () => void } {
    const key = `reserved-${process.pid}-${++reservations}`;
    const account = assignAccount(key, opts);
    const move = (paneId: string | null) =>
        withLock(() => {
            // Given to another since, if this took longer than the grace.
            const mine = recordOf(key)?.account === account;
            if (mine) removeRecord(AGENTS, key);
            if (!paneId) return;
            if (!mine && holderOf(account) !== null) throw new Error(`the account ${account} was given to another agent meanwhile; try again`);
            write(paneId, { account, at: Date.now() });
        });
    return { account, give: move, release: () => move(null) };
}

/**
 * An agent exited from a pane: its account has been unused since now, and
 * another pane may take it. With `startedAt`, only if that start, given to
 * assignAccount as `now`, is still the pane's last.
 */
export function noteExited(paneId: string, { startedAt }: { startedAt?: number } = {}): void {
    withLock(() => {
        const r = recordOf(paneId);
        if (r && (startedAt === undefined || r.at === startedAt)) write(paneId, { account: r.account, at: Date.now(), exited: true });
    });
}

/**
 * An agent starts, or runs, in a pane that was seen to have `account`: hold
 * the account for it, until Herdr shows the agent. False if the pane has lost it.
 */
export function holdAccount(paneId: string, account: string, { now = Date.now() } = {}): boolean {
    const holds = (r: PaneRecord | null) => r?.account === account && !r.exited && now - r.at < GRACE_MS && (!r.pid || Boolean(livePid(r)));
    if (holds(recordOf(paneId))) return true;
    return withLock(() => {
        const r = recordOf(paneId);
        if (r?.account !== account) return false;
        write(paneId, { account, at: now, pid: livePid(r) });
        return true;
    });
}

/**
 * Whether the pane with this id, which Herdr no longer lists, only moved to
 * another workspace, with its agent. One that `kronik sandbox` started still
 * runs as the account, which its environment and mounts name, so the account
 * stays taken under the old id until that process ends.
 */
export function movedWithAgent(paneId: string): boolean {
    if (!livePid(recordOf(paneId))) return false;
    try {
        return Boolean(herdr.getPane(paneId)); // Herdr finds it by its old id.
    } catch {
        return false; // It closed, and the process is about to end.
    }
}

/** Free the accounts of the panes in `gone`, a set of ids, which closed, and those of dead reservations. */
export function freePanes(gone: ReadonlySet<string>, { now = Date.now() } = {}): void {
    const free = ([id, r]: [string, PaneRecord | null]) => gone.has(id) || (isReservation(id) && now - (r?.at ?? 0) >= GRACE_MS);
    if (!readRecords<PaneRecord>(AGENTS).some(free)) return;
    withLock(() => {
        for (const [id] of readRecords<PaneRecord>(AGENTS).filter(free)) removeRecord(AGENTS, id);
    });
}

/**
 * Herdr shows an agent in a pane. If its record still has the pid of an earlier
 * one that has ended, as after a restart of Herdr, which restores its panes,
 * take that off: it would say that the pane's agent has gone (see useOnRecord).
 */
function forgetEnded(paneId: string): void {
    const ended = (r: PaneRecord | null): r is PaneRecord => Boolean(r?.pid && !livePid(r));
    if (!ended(recordOf(paneId))) return;
    withLock(() => {
        const r = recordOf(paneId);
        if (ended(r)) write(paneId, { ...r, pid: undefined });
    });
}

/**
 * Give an account to every pane of the configured workspaces that Herdr shows
 * an agent in and that has none, however the agent was started. Returns the
 * panes that got none.
 */
export function assignRunning({ config = loadConfig(), accounts = converse.listAccounts() }: { config?: Config; accounts?: Accounts } = {}): Refused[] {
    const live = herdr.listWorkspaces();
    const panes = herdr.listPanes().filter((p) => p.agent);
    const refused: Refused[] = [];
    for (const workspace of live) {
        const ws = workspaceConfig(config, workspace, { live });
        if (!ws) continue;
        for (const pane of panes.filter((p) => p.workspace_id === workspace.workspace_id)) {
            const own = accountOfPane(pane.pane_id, ws, accounts);
            if (own && accounts.some((a) => a.name === own)) {
                forgetEnded(pane.pane_id);
                continue;
            }
            try {
                assignAccount(pane.pane_id, { ws, accounts });
            } catch (error) {
                if (!(error instanceof NoAccountError || error instanceof UnusableAccountError)) throw error;
                const was = recordOf(pane.pane_id);
                refused.push({ pane, tab: herdr.getTab(pane.tab_id), error, account: (!was?.exited && was?.account) || null });
            }
        }
    }
    return refused;
}

/** Whether a pane isn't at its shell's prompt. */
function busy(pane: Pick<herdr.Pane, 'pane_id'>): boolean {
    try {
        return !herdr.shellIdle(pane.pane_id);
    } catch {
        return false; // The pane went away.
    }
}
