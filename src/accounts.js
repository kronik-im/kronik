// Which XMPP account each Herdr tab has: one record per tab,
// tabs/<tab id>.json: { account, at, exited, pane }, with `at` when an agent
// last started or exited there, in ms, `exited` true if it was an exit, and
// `pane` where it started, if `kronik sandbox` started it. Herdr keeps a tab's
// id across its own restarts.
//
// A tab gets an account when an agent starts in it, and keeps it until it
// closes, so that an agent started there again has the same name. When no
// account is free, that of a tab whose agent has gone is taken. Nothing here
// depends on a tab's title, which is the user's to change.
//
// Everything that writes these records holds one lock, so no two tabs ever
// have the same account.

import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { loadConfig, workspaceConfig, stateDir, readState, writeState, recordFile, readRecords, removeRecord } from './config.js';
import { accountNumber, accountsOf } from './naming.js';

/** Every account of the workspace has an agent, running or starting, or there are none. */
export class NoAccountError extends Error {}

/** The one account asked for has a running agent. */
export class AccountBusyError extends Error {}

/** Another pane of the tab has an agent, running or starting. */
export class TabBusyError extends Error {}

const TABS = 'tabs';
const SEEDED = 'tabs-seeded.json';
// An agent takes a while to start before Herdr shows it, so an account just
// given isn't taken back, nor a reservation dropped, for this long.
export const GRACE_MS = 2 * 60_000;

const alive = (pid) => {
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
        if (pid && !alive(pid) && claim(breaking)) {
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

const records = () => readRecords(TABS).filter(([, r]) => typeof r?.account === 'string');
const write = (tabId, account, at, { exited, pane } = {}) => writeState(recordFile(TABS, tabId), { account, at, ...(exited && { exited }), ...(pane && { pane }) });
const isReservation = (tabId) => tabId.startsWith('reserved-');

/** The account recorded for a tab, or null. `prefix` is that of the tab's workspace, which it must be one of. */
export function accountOfTab(tabId, prefix) {
    const account = readState(recordFile(TABS, tabId), null)?.account;
    return accountNumber(prefix, account) === null ? null : account;
}

/** The id of the tab that has an account, or null. */
export const tabOfAccount = (account) => records().find(([, r]) => r.account === account)?.[0] ?? null;

/**
 * What a record's account is doing, by Herdr's tabs and panes: 'running' or
 * 'starting' an agent, 'idle' in a tab with none, or 'closed' with its tab.
 * Herdr's list says which tabs closed, since it sends no tab.closed for one
 * that went with its last pane, and nothing at all when the shell exited.
 */
function accountUse(tabs, now) {
    const panes = herdr.listPanes();
    const live = new Set(tabs.map((t) => t.tab_id));
    return ([tabId, { account, at, exited }]) => {
        // No tabs at all: Herdr may not have restored them.
        if (live.size && !live.has(tabId) && !isReservation(tabId)) return 'closed';
        const own = panes.filter((p) => p.tab_id === tabId);
        if (own.some((p) => p.agent)) return 'running';
        if (!exited && now - at < GRACE_MS) return 'starting';
        return unseenAgentPane(account, own, { now }) ? 'running' : 'idle';
    };
}

/**
 * The pane, of a tab's `panes`, that an agent Herdr doesn't show runs in, or
 * null: one that is still starting, or that its launcher hides. Its run
 * hasn't ended then, and it began just now or its pane isn't back at the
 * shell's prompt.
 */
export function unseenAgentPane(account, panes, { now = Date.now() } = {}) {
    const run = readState(recordFile('runs', account), null);
    const pane = panes.find((p) => p.pane_id === run?.pane);
    if (!pane) return null;
    if (now - run.since < GRACE_MS) return pane;
    try {
        return herdr.shellIdle(pane.pane_id) ? null : pane;
    } catch {
        return null; // The pane went away.
    }
}

/**
 * The account to give a tab: its own, else the lowest free one, else that of
 * a tab that closed, else of the tab with no agent that has been unused the
 * longest. Changes nothing:
 * { account, from }, where `from` is the tab it's taken from, if any. With
 * `only`, that account or none: throws AccountBusyError if an agent uses it.
 */
export function pickAccount(tabId, { ws, accounts, only, now = Date.now() }) {
    const prefix = ws.account_prefix;
    const own = tabId && accountOfTab(tabId, prefix);
    const all = accountsOf(prefix, accounts.map((a) => a.name));
    if (own && all.includes(own) && (!only || own === only)) return { account: own, from: null };
    if (only) {
        const record = records().find(([, r]) => r.account === only);
        if (record && ['running', 'starting'].includes(accountUse(herdr.listTabs(), now)(record))) {
            throw new AccountBusyError(`${only}, whose worktree that is, has an agent running, or one that started in the last ${GRACE_MS / 60_000} minutes`);
        }
        return { account: only, from: record?.[0] ?? null };
    }
    if (!all.length) throw new NoAccountError(`there is no converse account ${prefix}-tab-N for workspace "${ws.label}"`);
    const taken = records().filter(([, r]) => all.includes(r.account));
    const free = all.find((a) => !taken.some(([, r]) => r.account === a));
    if (free) return { account: free, from: null };
    const tabs = herdr.listTabs();
    const useOf = accountUse(tabs, now);
    const by = Object.groupBy(taken.sort(([, a], [, b]) => a.at - b.at), useOf);
    const [from, record] = by.closed?.[0] ?? by.idle?.[0] ?? [];
    if (record) return { account: record.account, from };
    if (by.starting) {
        const tab = tabs.find((t) => by.starting.some(([id]) => id === t.tab_id));
        throw new NoAccountError(
            `no XMPP account of "${ws.label}" is free: an agent just started in ${tab ? `"${tab.label}"` : 'a new tab'}; try again in two minutes`,
        );
    }
    throw new NoAccountError(`each of the ${all.length} XMPP accounts of "${ws.label}" has a running agent; close one, or add an account`);
}

/**
 * Give a tab an account, for an agent that starts there. Asking again gives
 * the same one. Throws NoAccountError when every account has an agent.
 */
export function assignAccount(tabId, { ws, accounts, only, now = Date.now() }) {
    return withLock(() => {
        seed({ accounts });
        return assign(tabId, { ws, accounts, only, now });
    });
}

/**
 * The same for an agent that is starting in the tab's pane `pane` right now,
 * which is noted for GRACE_MS, as Herdr doesn't show it yet. Not as a run (see
 * runs.js): another pane may have the account's running agent, and nothing
 * would end the run of one that fails to start. With `alone`, throws
 * TabBusyError when another pane of the tab has an agent, whose account this
 * one would share or replace.
 */
export function startInTab(tabId, { ws, accounts, only, pane, alone, now = Date.now() }) {
    return withLock(() => {
        seed({ accounts });
        const own = accountOfTab(tabId, ws.account_prefix);
        const last = readState(recordFile(TABS, tabId), null);
        const starting = (p) => p.pane_id === last?.pane && now - last.at < GRACE_MS;
        const others = herdr.listPanes().filter((p) => p.tab_id === tabId && p.pane_id !== pane);
        if (alone && (others.some((p) => p.agent || starting(p)) || (own && unseenAgentPane(own, others, { now })))) {
            throw new TabBusyError('another pane of this tab has an agent running, or one that just started');
        }
        const account = assign(tabId, { ws, accounts, only, pane, now });
        // A handoff that launched this in the pane knows its start by `at`, and
        // frees the account at once if the agent fails to start (see noteExited).
        const run = readState(recordFile('runs', account), null);
        const launched = last?.account === account && !last.exited && now - last.at < GRACE_MS && pane && run?.pane === pane;
        if (launched) write(tabId, account, last.at, { pane });
        return account;
    });
}

/** Call it with the lock. */
function assign(tabId, { ws, accounts, only, pane, now }) {
    const { account, from } = pickAccount(tabId, { ws, accounts, only, now });
    const was = readState(recordFile(TABS, tabId), null)?.account;
    if (from) removeRecord(TABS, from);
    // Or a tab closing later would log out an account it no longer has.
    const left = [from, was && was !== account && tabId].filter(Boolean);
    for (const [pane, p] of readRecords('panes')) if (left.includes(p?.tab)) removeRecord('panes', pane);
    write(tabId, account, now, { pane });
    return account;
}

let reservations = 0;

/**
 * An account for a tab that isn't open yet: { account, give, release }.
 * `give(tabId)` makes it that tab's, and `release()` frees it if it wasn't.
 */
export function reserveAccount(opts) {
    const key = `reserved-${process.pid}-${++reservations}`;
    const account = assignAccount(key, opts);
    const move = (tabId) =>
        withLock(() => {
            // Given to another since, if this took longer than the grace.
            const mine = accountOfTab(key, opts.ws.account_prefix) === account;
            if (mine) removeRecord(TABS, key);
            if (!tabId) return;
            if (!mine && tabOfAccount(account) !== null) throw new Error(`the account ${account} was given to another tab meanwhile; try again`);
            write(tabId, account, Date.now());
        });
    return { account, give: move, release: () => move(null) };
}

/**
 * An agent exited from a tab: its account has been unused since now, and
 * another tab may take it. With `startedAt`, only if that start, given to
 * assignAccount as `now`, is still the tab's last.
 */
export function noteExited(tabId, { startedAt } = {}) {
    withLock(() => {
        const r = readState(recordFile(TABS, tabId), null);
        if (r && (startedAt === undefined || r.at === startedAt)) write(tabId, r.account, Date.now(), { exited: true });
    });
}

/**
 * An agent starts, or runs, in a tab that was seen to have `account`: hold
 * the account for it, until Herdr shows the agent. False if the tab has lost it.
 */
export function holdAccount(tabId, account, { now = Date.now() } = {}) {
    const holds = (r) => r?.account === account && !r.exited && now - r.at < GRACE_MS;
    if (holds(readState(recordFile(TABS, tabId), null))) return true;
    return withLock(() => {
        if (readState(recordFile(TABS, tabId), null)?.account !== account) return false;
        write(tabId, account, now);
        return true;
    });
}

/** Free the accounts of the tabs that don't pass `keep`, such as one that closed. */
export function freeTabs(keep, { now = Date.now() } = {}) {
    if (!readRecords(TABS).some(([id]) => !keep(id))) return;
    withLock(() => {
        for (const [id, r] of readRecords(TABS)) {
            const reserved = isReservation(id) && now - (r?.at ?? 0) < GRACE_MS;
            if (!keep(id) && !reserved) removeRecord(TABS, id);
        }
    });
}

/**
 * Give an account to every tab of the configured workspaces that Herdr shows
 * an agent in and that has none, however the agent was started. Returns the
 * tabs that got none: [{ tab, error }].
 */
export function assignRunning({ config = loadConfig(), accounts = converse.listAccounts() } = {}) {
    if (readState(SEEDED, null) === null) withLock(() => seed({ config, accounts }));
    const live = herdr.listWorkspaces();
    const panes = herdr.listPanes();
    const tabs = herdr.listTabs().filter((t) => herdr.agentPane(panes, t.tab_id));
    const refused = [];
    for (const workspace of live) {
        const ws = workspaceConfig(config, workspace, { live });
        if (!ws) continue;
        for (const tab of tabs.filter((t) => t.workspace_id === workspace.workspace_id)) {
            const own = accountOfTab(tab.tab_id, ws.account_prefix);
            if (own && accounts.some((a) => a.name === own)) continue;
            try {
                assignAccount(tab.tab_id, { ws, accounts });
            } catch (error) {
                if (!(error instanceof NoAccountError)) throw error;
                refused.push({ tab, error });
            }
        }
    }
    return refused;
}

/**
 * Once, when there are no records yet: Kronik used to read a tab's account
 * from the number its title starts with ("4. PROJ-175"), so the tabs open now
 * keep the accounts their agents run as. What was kept by nickname or
 * account then is converted too. Call it with the lock.
 */
function seed({ config = loadConfig(), accounts }) {
    if (readState(SEEDED, null) !== null) return;
    const live = herdr.listWorkspaces();
    const tabs = herdr.listTabs();
    if (!tabs.length) return; // Herdr may not have restored them.
    const panes = herdr.listPanes();
    const names = new Set(accounts.map((a) => a.name));
    const hasAgent = (t) => Boolean(herdr.agentPane(panes, t.tab_id));
    for (const workspace of live) {
        const ws = workspaceConfig(config, workspace, { live });
        if (!ws) continue;
        const own = tabs.filter((t) => t.workspace_id === workspace.workspace_id);
        // Of two tabs with one number, the one with an agent.
        for (const tab of own.sort((a, b) => hasAgent(b) - hasAgent(a))) {
            const n = /^(\d+)(\.|\s|$)/.exec(tab.label ?? '')?.[1];
            const account = `${ws.account_prefix}-tab-${Number(n)}`;
            if (!n || !names.has(account) || accountNumber(ws.account_prefix, account) === null) continue;
            if (tabOfAccount(account) === null) write(tab.tab_id, account, Date.now());
        }
    }
    // vacated/<account>.json: { tab, label } is now vacated/<tab>.json: { label }.
    for (const [key, mark] of readRecords('vacated')) {
        if (!mark?.tab) continue;
        const { tab, ...rest } = mark;
        writeState(recordFile('vacated', tab), rest);
        removeRecord('vacated', key);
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
    writeState(SEEDED, { at: Date.now() });
}
