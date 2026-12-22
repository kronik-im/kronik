// When the agent running as each account started, and who it handed work to
// since. An account outlives the agents in its pane, so without this a new
// agent would get what was meant for an earlier one.
//
// One file per account, runs/<account>.json: { since, pane, tab }, with since
// in ms. In files, so that a restarted relay still knows a running agent's
// start.
//
// The agents it handed work to are a file each, handoffs/<account>/<theirs>.json,
// by their accounts, since an agent may run several handoffs at once.

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { readState, writeState, stateDir, recordFile, readRecords, removeRecordIfSame } from './config.js';
import { dropRoomPostsBefore } from './queue.js';

const RUNS = 'runs';
const runFile = (account) => recordFile(RUNS, account);
const delegatesDir = (account) => join('handoffs', account);

/**
 * A new agent starts as this account: forget what was an earlier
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
 * whose account is in none.
 */
export function ensureRuns(agents) {
    for (const { account, pane, tab } of agents) {
        if (!inRun(account, pane.pane_id)) beginRun(account, { pane: pane.pane_id, tab: tab.tab_id });
    }
}

/** A pane moved to another tab: so did the run in it. */
export function moveRun(pane, tab) {
    for (const [account, run] of readRecords(RUNS)) if (run?.pane === pane) writeState(runFile(account), { ...run, tab });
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

/** The agent running as `account` handed work to the one running as `to`. */
export function recordDelegate(account, to) {
    if (account) writeState(recordFile(delegatesDir(account), to), true);
}

/** The accounts of the agents that the account's agent handed work to. */
export const delegatesOf = (account) => new Set(readRecords(delegatesDir(account)).map(([to]) => to));
