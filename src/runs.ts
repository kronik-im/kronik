// When the agent running as each account started, and who it handed work to
// since. An account outlives the agents in its seat, so without this a new
// agent would get what was meant for an earlier one.
//
// One file per account, runs/<account>.json: { since, pane, tab, host }, with
// since in ms. The pane and tab are the key and view of its seat (see host.ts),
// under the names they had when there was only Herdr, which a record without a
// host is from. In files, so that a restarted relay still knows a running
// agent's start.
//
// The agents it handed work to are a file each, handoffs/<account>/<theirs>.json,
// by their accounts, since an agent may run several handoffs at once.

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { readState, writeState, stateDir, recordFile, readRecords, removeRecordIfSame } from './config.js';
import type { Seat } from './host.js';
import { hostNameOf } from './hosts.js';
import { dropRoomPostsBefore } from './queue.js';

/** An agent's run. */
export interface Run {
    since: number;
    /** Its seat: the host, key and view. */
    host: string;
    key: string;
    view: string;
}

/** The same, as its file has it. */
interface RunRecord {
    since: number;
    pane: string;
    tab: string;
    host?: string;
}

const fromRecord = (r: RunRecord): Run => ({ since: r.since, host: hostNameOf(r), key: r.pane, view: r.tab });
const toRecord = ({ since, host, key, view }: Run): RunRecord => ({ since, pane: key, tab: view, host });

const RUNS = 'runs';
/** An account's run, if it is in one. */
export function runOf(account: string): Run | null {
    const record = readState<RunRecord | null>(runFile(account), null);
    return record && fromRecord(record);
}
/** The runs there are, by account. */
export const allRuns = (): [account: string, run: Run][] =>
    readRecords<RunRecord>(RUNS).flatMap(([account, r]) => (r ? [[account, fromRecord(r)] as [string, Run]] : []));

const runFile = (account: string) => recordFile(RUNS, account);
const delegatesDir = (account: string) => join('handoffs', account);

/**
 * A new agent starts as this account: forget what was an earlier
 * agent's. A handoff calls this before it launches the agent, with the time
 * the handoff began, so that what is sent to the agent while it starts counts.
 */
export function beginRun(account: string, { host, key, view, since = Date.now() }: Omit<Run, 'since'> & Partial<Run>): void {
    rmSync(join(stateDir(), delegatesDir(account)), { recursive: true, force: true });
    dropRoomPostsBefore(account, since);
    // Last, so that a failure above is tried again.
    writeState(runFile(account), toRecord({ since, host, key, view }));
}

/**
 * Start a run for each of `agents`, all those their hosts show now (see allAgents),
 * whose account is in none.
 */
export function ensureRuns(agents: Iterable<{ account: string; seat: Pick<Seat, 'host' | 'key' | 'view'> }>): void {
    for (const { account, seat } of agents) {
        if (!inRun(account, seat.key)) beginRun(account, { host: seat.host, key: seat.key, view: seat.view });
    }
}

/** A seat moved to another view: so did the run in it. */
export function moveRun(key: string, view: string): void {
    for (const [account, run] of allRuns()) if (run.key === key) writeState(runFile(account), toRecord({ ...run, view }));
}

/** Is the account's current run that of the agent in this seat? */
export const inRun = (account: string, key: string): boolean => runOf(account)?.key === key;

/** When the account's agent started, in ms, or null when that isn't known. */
export const runSince = (account: string): number | null => runOf(account)?.since ?? null;

/** End the runs in a host that don't pass `keep`, such as that of an agent that exited. */
export function endRuns(host: string, keep: (run: Run) => boolean): void {
    for (const [account, record] of readRecords<RunRecord>(RUNS)) {
        const run = record && fromRecord(record);
        // A handoff may have begun the next run since.
        if (!run || (run.host === host && !keep(run))) removeRecordIfSame(RUNS, account, record);
    }
}

/** The agent running as `account` handed work to the one running as `to`. */
export function recordDelegate(account: string | null | undefined, to: string): void {
    if (account) writeState(recordFile(delegatesDir(account), to), true);
}

/** The accounts of the agents that the account's agent handed work to. */
export const delegatesOf = (account: string): Set<string> => new Set(readRecords(delegatesDir(account)).map(([to]) => to));
