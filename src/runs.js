// When the agent in each account's tab started, and who it handed work to
// since. An account outlives the agents in its tab, so without this a new
// agent would get what was meant for an earlier one.
//
// One file per account, runs/<account>.json: { since, pane, tab }, with since
// in ms. In files, so that a restarted relay still knows a running agent's
// start.
//
// The agents it handed work to are a file each, handoffs/<account>/<nick>.json,
// since an agent may run several handoffs at once.

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { readState, writeState, stateDir, recordFile, readRecords, removeRecordIfSame } from './config.js';
import { dropRoomPostsBefore } from './queue.js';

const RUNS = 'runs';
const runFile = (account) => recordFile(RUNS, account);
const delegatesDir = (account) => join('handoffs', account);

/**
 * A new agent starts in this account's tab: forget what was an earlier
 * agent's. A handoff calls this before it launches the agent, with the time
 * the handoff began, so that what is sent to the agent while it starts counts.
 */
export function beginRun(account, { pane, tab, since = Date.now() }) {
    rmSync(join(stateDir(), delegatesDir(account)), { recursive: true, force: true });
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
    for (const [account, run] of readRecords(RUNS)) {
        // A handoff may have begun the next run since.
        if (!run || !keep(run)) removeRecordIfSame(RUNS, account, run);
    }
}

/** The agent running as `account` handed work to the agent `nick`. */
export function recordDelegate(account, nick) {
    if (account) writeState(recordFile(delegatesDir(account), nick), true);
}

/** The nicks of the agents that the account's agent handed work to. */
export const delegatesOf = (account) => new Set(readRecords(delegatesDir(account)).map(([nick]) => nick));
