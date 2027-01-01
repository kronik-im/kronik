// What the Herdr host keeps of its panes, besides the accounts (see
// accounts.ts), by pane id: which of them a handoff may use again, and the
// titles their agents gave. And which agents are in a tab.

import * as herdr from './herdr.js';
import { HERDR } from './herdr.js';
import { visibleAccounts, type Account } from '../converse.js';
import { readState, writeState, recordFile, readRecords, removeRecord, type ConfiguredWorkspace } from '../config.js';
import { accountAt, freeSeats, hasUnseenAgent, movedWithAgent, seatsWithAccounts } from '../accounts.js';
import { nameIfReadable } from '../agents.js';
import type { Seat } from '../host.js';
import { allRuns } from '../runs.js';

const STATES = ['working', 'blocked', 'idle', 'done'] as const;

/** A status of Herdr's, as Kronik has it. */
export const stateOf = (status: string | null | undefined): Seat['state'] => (status ? (STATES.find((s) => s === status) ?? 'unknown') : null);

export const seatOf = (pane: herdr.Pane): Seat => ({
    host: HERDR,
    key: pane.pane_id,
    view: pane.tab_id,
    area: pane.workspace_id,
    agent: pane.agent ?? null,
    state: stateOf(pane.agent_status),
    cwd: pane.cwd ?? null,
});

type InWorkspace = Pick<herdr.Tab, 'tab_id' | 'workspace_id'>;

/** Whether an agent runs in a pane, whether or not Herdr shows it. */
export const inUse = (pane: herdr.Pane): boolean => Boolean(pane.agent) || hasUnseenAgent(seatOf(pane));

/** The panes of a tab with a running agent, whether or not Herdr shows it. */
export const panesInUse = (tab: InWorkspace): herdr.Pane[] => herdr.listPanes(tab.workspace_id).filter((p) => p.tab_id === tab.tab_id && inUse(p));

/** The running agents of a tab that have a name, as they stand in it. */
export function agentsIn(
    tab: InWorkspace,
    ws: Pick<ConfiguredWorkspace, 'room'>,
    { accounts = visibleAccounts() }: { accounts?: readonly Account[] } = {},
): { pane: herdr.Pane; nick: string }[] {
    return panesInUse(tab).flatMap((pane) => {
        const account = accountAt(pane.pane_id, ws, accounts);
        const nick = account && nameIfReadable(account, accounts);
        return nick ? [{ pane, nick }] : [];
    });
}

export const LABELS = 'labels';

/**
 * The title the agent `nick` in a pane last gave its tab, whether or not the
 * tab shows it (see titles.js), or null. Not that of an agent with another
 * name, which was in the pane before.
 */
export function titleOf(paneId: string, nick: string | null | undefined): string | null {
    const title = readState<string | null>(recordFile(LABELS, paneId), null);
    return nick && (title === nick || title?.startsWith(`${nick}: `)) ? title : null;
}

// The panes `kronik handoff` started an agent in: vacated/<pane id>.json, {}
// and, once that agent exits and leaves its shell, its tab's title then:
// { label }. While the title stays as the agent left it, a handoff may start an
// agent there again; a title the user changed says the tab is theirs. Only
// panes Kronik started an agent in are marked, never one where the user ran
// an agent themselves.
const VACATED = 'vacated';
const vacatedFile = (paneId: string) => recordFile(VACATED, paneId);

const vacatedMark = (paneId: string) => readState<{ label?: unknown } | null>(vacatedFile(paneId), null);

/** `kronik handoff` started an agent in this pane. */
export const noteStarted = (paneId: string): void => writeState(vacatedFile(paneId), {});

/**
 * An agent exited from this pane: free it, if `kronik handoff` started that
 * agent. Only once: an agent the user later runs in that pane themselves
 * doesn't free it again. Without a `label` it isn't freed at all.
 */
export function markVacated(paneId: string, label?: string): void {
    const mark = vacatedMark(paneId);
    if (!mark || mark.label !== undefined) return;
    if (label === undefined) removeRecord(VACATED, paneId);
    else writeState(vacatedFile(paneId), { label });
}

/** The agent in a pane has exited: the next one there has no title yet. */
export const forgetTitle = (paneId: string): void => removeRecord(LABELS, paneId);

/** Whether an agent that Kronik started exited from this pane, and its tab's title is still as it was then. */
export function isVacated(paneId: string, tab: Pick<herdr.Tab, 'label'>): boolean {
    const label = vacatedMark(paneId)?.label;
    return typeof label === 'string' && label === tab.label;
}

// The panes `kronik handoff --split` opened: splits/<pane id>.json, {} and,
// once the agent it started there exits, { free: true }. The next --split in
// that tab may then use the pane. Its tab's title says nothing here, since it
// changes with each agent that comes or goes.
const SPLITS = 'splits';
// How long after a failed start its exit hook may still come: it logs the
// agent out before it frees the pane.
const LATE_EXIT_MS = 10_000;
const splitMark = (paneId: string) => readState<{ free?: boolean; failedAt?: number } | null>(recordFile(SPLITS, paneId), null);

/** `kronik handoff --split` is about to start an agent in this pane, which it opened. */
export const noteSplit = (paneId: string): void => writeState(recordFile(SPLITS, paneId), {});

/** The agent `kronik handoff --split` was to start in this pane never ran, or exited as it started. */
export const noteSplitFailed = (paneId: string): void => writeState(recordFile(SPLITS, paneId), { free: true, failedAt: Date.now() });

/**
 * An agent exited from this pane. Only the first frees it, as in markVacated:
 * a later one was the user's, unless it's the one that just failed to start.
 */
export function freeSplit(paneId: string): void {
    const mark = splitMark(paneId);
    if (mark?.failedAt && Date.now() - mark.failedAt < LATE_EXIT_MS) return;
    if (mark?.free) removeRecord(SPLITS, paneId);
    else if (mark) writeState(recordFile(SPLITS, paneId), { free: true });
}

/** Kronik can't tell whether the agent --split was to start in this pane runs, so the pane isn't used again. */
export const forgetSplit = (paneId: string): void => removeRecord(SPLITS, paneId);

/**
 * Whether a pane that --split opened has had no agent since the one Kronik
 * started there exited. Not while the exit hook of a failed start may still
 * come, which would end the run of the next agent there.
 */
export function isFreeSplit(paneId: string): boolean {
    const mark = splitMark(paneId);
    return mark?.free === true && !(mark.failedAt && Date.now() - mark.failedAt < LATE_EXIT_MS);
}

// What Kronik keeps by pane, besides the accounts. For labels, see titles.js.
const BY_PANE = [VACATED, SPLITS, LABELS];

/**
 * The panes Kronik has something noted for that Herdr no longer has, as a set
 * of ids, with those of `tabId`, a tab that closed. When Herdr lists none at
 * all it may not have restored them, so then only those last known in that tab.
 * Not one that moved to another workspace, while its agent runs.
 */
export function closedPanes(tabId?: string | null): Set<string> {
    const runs = allRuns().flatMap(([, run]) => (run.host === HERDR ? [run] : []));
    // Read before Herdr's list, so that a pane opened meanwhile isn't missed there.
    const known = [...seatsWithAccounts(HERDR).map(([id]) => id), ...BY_PANE.flatMap((d) => readRecords(d).map(([id]) => id)), ...runs.map((r) => r.key)];
    const panes = herdr.listPanes();
    const live = new Set(panes.filter((p) => p.tab_id !== tabId).map((p) => p.pane_id));
    if (!panes.length) return new Set(tabId ? runs.filter((r) => r.view === tabId).map((r) => r.key) : []);
    return new Set([...new Set(known)].filter((id) => !live.has(id) && !movedWithAgent(id)));
}

/** Forget all that is kept of the panes in `gone`, a set of ids, and free their accounts. */
export function forgetPanes(gone: ReadonlySet<string>): void {
    for (const dir of BY_PANE) for (const id of gone) removeRecord(dir, id);
    freeSeats(gone);
}
