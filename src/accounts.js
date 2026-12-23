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
// Everything that writes these records holds one lock, so no two panes ever
// have the same account.

import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { loadConfig, workspaceConfig, stateDir, readState, writeState, recordFile, readRecords, removeRecord } from './config.js';
import { accountNumber, looksLikeAgents } from './naming.js';

/** Every account of the workspace has an agent, running or starting, or there are none. */
export class NoAccountError extends Error {}

/** The one account asked for has a running agent. */
export class AccountBusyError extends Error {}

const AGENTS = 'agents';
const SEEDED = 'agents-seeded.json';
/** The records of accounts that aren't finished, which no agent gets (see new-accounts.js). */
export const UNFINISHED = 'unfinished';
// An agent takes a while to start before Herdr shows it, so an account just
// given isn't taken back, nor a reservation dropped, for this long.
export const GRACE_MS = 2 * 60_000;

export const processAlive = (pid) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
};

/** Create `path` holding this process's pid, whole or not at all. Whether it was free. */
function claim(path) {
    const mine = `${path}.${process.pid}`;
    writeFileSync(mine, String(process.pid));
    try {
        linkSync(mine, path);
        return true;
    } catch (e) {
        if (e.code === 'EEXIST') return false;
        throw e;
    } finally {
        rmSync(mine, { force: true });
    }
}

const holder = (path) => {
    try {
        return Number(readFileSync(path, 'utf8'));
    } catch {
        return null; // Just let go.
    }
};

let held = false;

/** Run `fn` while no other process is in here. It must not be async. */
export function withLock(fn, { wait = 15_000 } = {}) {
    if (held) return fn();
    mkdirSync(stateDir(), { recursive: true });
    const lock = join(stateDir(), 'tabs.lock');
    const breaking = `${lock}.break`;
    for (const end = Date.now() + wait; !claim(lock); ) {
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

const isReservation = (id) => id.startsWith('reserved-');
const recordOf = (paneId) => readState(recordFile(AGENTS, paneId), null);
const records = () => readRecords(AGENTS).filter(([, r]) => typeof r?.account === 'string');
const write = (paneId, { account, at, exited, pid }) =>
    writeState(recordFile(AGENTS, paneId), { account, at, ...(exited && { exited }), ...(pid && { pid }) });

/** The accounts that aren't finished, by name, with their marks. */
export const unfinishedAccounts = () => new Map(readRecords(UNFINISHED));

/** The panes that have an account: [[pane id, { account }]]. */
export const panesWithAccounts = () => records().filter(([id]) => !isReservation(id));

/** The account recorded for a pane, or null. `prefix` is that of the pane's workspace, which it must be one of. */
export function accountOfPane(paneId, prefix) {
    const account = recordOf(paneId)?.account;
    return looksLikeAgents(prefix, account) ? account : null;
}

/** The id of the pane that has an account, or null. */
export const paneOfAccount = (account) => records().find(([, r]) => r.account === account)?.[0] ?? null;

/**
 * What a record's account is doing, by Herdr's panes: 'running' or 'starting'
 * an agent, 'idle' in a pane with none, or 'closed' with its pane. Herdr's
 * list says which panes closed, since it sends no event for one whose shell
 * exited.
 */
function accountUse(now) {
    const panes = new Map(herdr.listPanes().map((p) => [p.pane_id, p]));
    return ([id, r]) => {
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
 * Whether a pane, as Herdr lists it, has an agent that Herdr doesn't show: one
 * that is still starting, or that Herdr doesn't know or its launcher hides.
 * Its run hasn't ended then, or the process `kronik sandbox` became is alive,
 * and it began just now or the pane isn't back at the shell's prompt.
 */
export function hasUnseenAgent(pane, { now = Date.now() } = {}) {
    const r = recordOf(pane.pane_id);
    if (!r || pane.agent) return false;
    const run = readState(recordFile('runs', r.account), null);
    const inRun = run?.pane === pane.pane_id;
    if (inRun && now - run.since < GRACE_MS) return true;
    if (!inRun && (r.exited || !livePid(r))) return false;
    return busy(pane);
}

/** The pid of a record, if that process still runs. */
const livePid = (r) => (r?.pid && processAlive(r.pid) ? r.pid : undefined);

/**
 * The account to give a pane: its own, else the first free one, else that of
 * a pane that closed, else of the pane with no agent that has been unused the
 * longest. Changes nothing:
 * { account, from }, where `from` is the pane it's taken from, if any. With
 * `only`, that account or none: throws AccountBusyError if an agent uses it.
 */
export function pickAccount(paneId, { ws, accounts, only, now = Date.now() }) {
    const prefix = ws.account_prefix;
    const own = paneId && accountOfPane(paneId, prefix);
    // Throws, saying why, rather than give the pane's agent another name.
    if (own && (!only || only === own) && converse.accountRole(prefix, own, accounts) === 'unreadable') converse.accountConfig(own, accounts);
    const unfinished = unfinishedAccounts();
    const every = converse.agentAccounts(prefix, accounts);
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
    if (!all.length) throw new NoAccountError(`there is no converse account ${prefix}-<name> for an agent of workspace "${ws.label}"; set it up with: kronik setup "${ws.label}" --room <jid> --agents <n>`);
    const taken = records().filter(([, r]) => all.includes(r.account));
    const free = all.find((a) => !taken.some(([, r]) => r.account === a));
    if (free) return { account: free, from: null };
    const by = Object.groupBy(taken.sort(([, a], [, b]) => a.at - b.at), accountUse(now));
    const [from, record] = by.closed?.[0] ?? by.idle?.[0] ?? [];
    if (record) return { account: record.account, from };
    if (by.starting) {
        const pane = herdr.listPanes().find((p) => by.starting.some(([id]) => id === p.pane_id));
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
export function assignAccount(paneId, { ws, accounts, only, now = Date.now() }) {
    return withLock(() => {
        seed({ accounts });
        return assign(paneId, { ws, accounts, only, now });
    });
}

/**
 * The same for an agent that the process `pid` is about to become in the pane.
 * Not noted as a run (see runs.js), which nothing would end if it fails to start.
 */
export function startInPane(paneId, { ws, accounts, only, pid, now = Date.now() }) {
    return withLock(() => {
        seed({ accounts });
        const last = recordOf(paneId);
        const account = assign(paneId, { ws, accounts, only, pid, now });
        // A handoff that launched this in the pane knows its start by `at`, and
        // frees the account at once if the agent fails to start (see noteExited).
        const run = readState(recordFile('runs', account), null);
        const launched = last?.account === account && !last.exited && now - last.at < GRACE_MS && run?.pane === paneId;
        if (launched) write(paneId, { account, at: last.at, pid });
        return account;
    });
}

/** Call it with the lock. */
function assign(paneId, { ws, accounts, only, pid, now }) {
    const { account, from } = pickAccount(paneId, { ws, accounts, only, now });
    const was = recordOf(paneId);
    if (from) removeRecord(AGENTS, from);
    write(paneId, { account, at: now, pid: pid ?? (was?.account === account ? livePid(was) : undefined) });
    return account;
}

let reservations = 0;

/**
 * An account for a pane that isn't open yet: { account, give, release }.
 * `give(paneId)` makes it that pane's, and `release()` frees it if it wasn't.
 */
export function reserveAccount(opts) {
    const key = `reserved-${process.pid}-${++reservations}`;
    const account = assignAccount(key, opts);
    const move = (paneId) =>
        withLock(() => {
            // Given to another since, if this took longer than the grace.
            const mine = accountOfPane(key, opts.ws.account_prefix) === account;
            if (mine) removeRecord(AGENTS, key);
            if (!paneId) return;
            if (!mine && paneOfAccount(account) !== null) throw new Error(`the account ${account} was given to another pane meanwhile; try again`);
            write(paneId, { account, at: Date.now() });
        });
    return { account, give: move, release: () => move(null) };
}

/**
 * An agent exited from a pane: its account has been unused since now, and
 * another pane may take it. With `startedAt`, only if that start, given to
 * assignAccount as `now`, is still the pane's last.
 */
export function noteExited(paneId, { startedAt } = {}) {
    withLock(() => {
        const r = recordOf(paneId);
        if (r && (startedAt === undefined || r.at === startedAt)) write(paneId, { account: r.account, at: Date.now(), exited: true });
    });
}

/**
 * An agent starts, or runs, in a pane that was seen to have `account`: hold
 * the account for it, until Herdr shows the agent. False if the pane has lost it.
 */
export function holdAccount(paneId, account, { now = Date.now() } = {}) {
    const holds = (r) => r?.account === account && !r.exited && now - r.at < GRACE_MS && (!r.pid || processAlive(r.pid));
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
export function movedWithAgent(paneId) {
    if (!livePid(recordOf(paneId))) return false;
    try {
        return Boolean(herdr.getPane(paneId)); // Herdr finds it by its old id.
    } catch {
        return false; // It closed, and the process is about to end.
    }
}

/** Free the accounts of the panes in `gone`, a set of ids, which closed, and those of dead reservations. */
export function freePanes(gone, { now = Date.now() } = {}) {
    const free = ([id, r]) => gone.has(id) || (isReservation(id) && now - (r?.at ?? 0) >= GRACE_MS);
    if (!readRecords(AGENTS).some(free)) return;
    withLock(() => {
        for (const [id] of readRecords(AGENTS).filter(free)) removeRecord(AGENTS, id);
    });
}

/**
 * Give an account to every pane of the configured workspaces that Herdr shows
 * an agent in and that has none, however the agent was started. Returns the
 * panes that got none: [{ pane, tab, error }].
 */
export function assignRunning({ config = loadConfig(), accounts = converse.listAccounts() } = {}) {
    convertRecords({ config, accounts });
    const live = herdr.listWorkspaces();
    const panes = herdr.listPanes().filter((p) => p.agent);
    const refused = [];
    for (const workspace of live) {
        const ws = workspaceConfig(config, workspace, { live });
        if (!ws) continue;
        for (const pane of panes.filter((p) => p.workspace_id === workspace.workspace_id)) {
            const own = accountOfPane(pane.pane_id, ws.account_prefix);
            if (own && accounts.some((a) => a.name === own)) continue;
            try {
                assignAccount(pane.pane_id, { ws, accounts });
            } catch (error) {
                if (!(error instanceof NoAccountError)) throw error;
                refused.push({ pane, tab: herdr.getTab(pane.tab_id), error });
            }
        }
    }
    return refused;
}

/** Convert the records of earlier versions, once: see seed. */
export function convertRecords({ config, accounts } = {}) {
    if (readState(SEEDED, null) === null) withLock(() => seed({ config, accounts: accounts ?? converse.listAccounts() }));
}

/**
 * Once, when there are no records by pane yet: Kronik used to give accounts to
 * tabs (tabs/<tab id>.json), and before that to read a tab's account from its
 * title. The agents running now keep theirs. Call it with the lock.
 */
function seed({ config = loadConfig(), accounts }) {
    if (readState(SEEDED, null) !== null) return;
    const tabs = herdr.listTabs();
    const panes = herdr.listPanes();
    if (!tabs.length || !panes.length) return; // Herdr may not have restored them.
    const byTab = readState('tabs-seeded.json', null) === null ? seedFromTitles({ config, accounts, tabs, panes }) : readRecords('tabs');
    // The pane of the tab's run, whose agent had its messages, if one is there still.
    const paneIn = (tabId, r) => {
        const own = panes.filter((p) => p.tab_id === tabId);
        const run = r && readState(recordFile('runs', r.account), null);
        const inRun = own.find((p) => p.pane_id === run?.pane);
        return ((inRun && (inRun.agent || busy(inRun)) ? inRun : null) ?? own.find((p) => p.agent) ?? own.find((p) => p.pane_id === r?.pane) ?? own[0])?.pane_id;
    };
    for (const [tabId, r] of byTab) {
        const pane = typeof r?.account === 'string' && paneIn(tabId, r);
        if (pane && !recordOf(pane) && paneOfAccount(r.account) === null) write(pane, r);
    }
    // vacated/<tab>.json: { label } is now vacated/<pane>.json, and was
    // vacated/<account>.json: { tab, label } before that.
    const records = new Map(byTab);
    for (const [key, mark] of readRecords('vacated')) {
        const { tab = key, ...rest } = mark ?? {};
        const pane = paneIn(tab, records.get(tab));
        if (pane && mark) writeState(recordFile('vacated', pane), rest);
        removeRecord('vacated', key);
    }
    writeState(SEEDED, { at: Date.now() });
    // A relay from before the upgrade would go on with the old records, and
    // answer in the old format. The next hook starts a new one.
    const relay = readState('relay.pid', null);
    if (byTab.length && relay !== process.pid && isRelay(relay)) process.kill(relay, 'SIGTERM');
    for (const dir of ['tabs', 'panes']) for (const [key] of readRecords(dir)) removeRecord(dir, key);
}

/** Whether a pid is a relay's: the one in a file a dead relay left may be anyone's by now. */
function isRelay(pid) {
    const ps = Number.isInteger(pid) && spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    return Boolean(ps) && ps.status === 0 && /\brelay run\s*$/.test(ps.stdout);
}

/** Whether a pane isn't at its shell's prompt. */
function busy(pane) {
    try {
        return !herdr.shellIdle(pane.pane_id);
    } catch {
        return false; // The pane went away.
    }
}

/**
 * From the oldest version, which had no records at all but the number a tab's
 * title starts with ("4. PROJ-175"): [[tab id, { account, at }]].
 */
function seedFromTitles({ config, accounts, tabs, panes }) {
    const live = herdr.listWorkspaces();
    const names = new Set(accounts.map((a) => a.name));
    const hasAgent = (t) => panes.some((p) => p.tab_id === t.tab_id && p.agent);
    const out = [];
    for (const workspace of live) {
        const ws = workspaceConfig(config, workspace, { live });
        if (!ws) continue;
        const own = tabs.filter((t) => t.workspace_id === workspace.workspace_id);
        // Of two tabs with one number, the one with an agent.
        for (const tab of own.sort((a, b) => hasAgent(b) - hasAgent(a))) {
            const n = /^(\d+)(\.|\s|$)/.exec(tab.label ?? '')?.[1];
            const account = `${ws.account_prefix}-tab-${Number(n)}`;
            if (!n || !names.has(account) || accountNumber(ws.account_prefix, account) === null) continue;
            if (!out.some(([, r]) => r.account === account)) out.push([tab.tab_id, { account, at: Date.now() }]);
        }
    }
    // handoffs/<account>/<nick>.json is now handoffs/<account>/<account>.json.
    for (const asker of names) {
        const dir = join('handoffs', asker);
        for (const [nick] of readRecords(dir)) {
            if (!/^tab-\d+$/.test(nick)) continue;
            writeState(recordFile(dir, asker.replace(/tab-\d+$/, nick)), true);
            removeRecord(dir, nick);
        }
    }
    return out;
}
