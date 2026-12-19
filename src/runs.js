// When the agent in each account's tab started, and who it handed work to
// since. An account outlives the agents in its tab, so without this a new
// agent would get what was meant for an earlier one.
//
// One file per account, runs/<account>.json: { since, pane, tab }, with since
// in ms. In files, so that a restarted relay still knows a running agent's
// start.

import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readState, writeState, stateDir } from './config.js';
import { dropRoomPostsBefore } from './queue.js';

const DIR = 'runs';
const DELEGATES = 'handoffs.json';
const runFile = (account) => join(DIR, `${account}.json`);

/**
 * A new agent starts in this account's tab: forget what was an earlier
 * agent's. A handoff calls this before it launches the agent, with the time
 * the handoff began, so that what is sent to the agent while it starts counts.
 */
export function beginRun(account, { pane, tab, since = Date.now() }) {
    const all = readState(DELEGATES, {});
    if (all[account]) {
        delete all[account];
        writeState(DELEGATES, all);
    }
    dropRoomPostsBefore(account, since);
    // Last, so that a failure above is tried again.
    writeState(runFile(account), { since, pane, tab });
}

/**
 * Start a run for each of `agents`, all those Herdr shows now (see allAgents),
 * whose account is in none. Two tabs with one number share an account: its
 * run stays while its pane is one of theirs.
 */
export function ensureRuns(agents) {
    for (const [account, own] of Map.groupBy(agents, (a) => a.account)) {
        if (own.some((a) => inRun(account, a.pane.pane_id))) continue;
        beginRun(account, { pane: own[0].pane.pane_id, tab: own[0].tab.tab_id });
    }
}

/** Is the account's current run that of the agent in this pane? */
export const inRun = (account, pane) => readState(runFile(account), null)?.pane === pane;

/** When the account's agent started, in ms, or null when that isn't known. */
export const runSince = (account) => readState(runFile(account), null)?.since ?? null;

/** End the runs that don't pass `keep`, such as that of an agent that exited. */
export function endRuns(keep) {
    let names = [];
    try {
        names = readdirSync(join(stateDir(), DIR));
    } catch {
        return; // None yet.
    }
    for (const name of names.filter((n) => n.endsWith('.json'))) {
        const run = readState(join(DIR, name), null);
        if (run && keep(run)) continue;
        // A handoff may have begun the next run since: read it again first.
        const now = readState(join(DIR, name), null);
        if (now?.since === run?.since && now?.pane === run?.pane) rmSync(join(stateDir(), DIR, name), { force: true });
    }
}

/** The agent running as `account` handed work to the agent `nick`. */
export function recordDelegate(account, nick) {
    if (!account) return;
    const all = readState(DELEGATES, {});
    all[account] = [...new Set([...(all[account] ?? []), nick])];
    writeState(DELEGATES, all);
}

/** The nicks of the agents that the account's agent handed work to. */
export const delegatesOf = (account) => new Set(readState(DELEGATES, {})[account] ?? []);
