// Where an agent that `kronik handoff` starts goes in Herdr: a tab of its own,
// one that an earlier agent left (see findEmptyTab) or else a new one. Beside
// the asker, a pane in its tab: one an earlier --split opened and whose agent
// has exited (see findFreeSplit), or else a new one.

import * as herdr from './herdr.js';
import type { Direction, Launch, Place, PlaceRequest, Started, View } from '../host.js';
import { shq } from '../exec.js';
import { messageOf } from '../json.js';
import { forgetSplit, inUse, isFreeSplit, isVacated, noteSplit, noteSplitFailed, noteStarted, panesInUse, titleOf } from './panes.js';
import { giveTitle, noteTitle, refreshTitle } from './titles.js';

/** A tab, and the id of the pane in it to use. */
interface Spot {
    tab: herdr.Tab;
    pane: string;
}

/** The asker's pane and tab, and where the new pane goes. */
type Beside = Spot & { direction: Direction };

/** Whether a pane's shell is at its prompt, with nothing running or suspended. */
function atPrompt(paneId: string): boolean {
    try {
        return herdr.shellIdle(paneId, { stopped: 'strict' });
    } catch {
        return false; // The pane went away.
    }
}

/**
 * The first tab a handoff may use again: { tab, pane }, or null. An agent that
 * Kronik started there exited, its title is still as that agent left it
 * (`vacated`), and the tab has no agent, and that pane is unfocused, at a bare
 * shell prompt that shows the agent gone, not suspended.
 */
export function findEmptyTab(tabs: readonly herdr.Tab[], panes: readonly herdr.Pane[], vacated = isVacated, idle = atPrompt): Spot | null {
    for (const tab of tabs) {
        const own = panes.filter((p) => p.tab_id === tab.tab_id);
        if (own.some(inUse)) continue;
        const pane = own.find((p) => !p.focused && vacated(p.pane_id, tab) && idle(p.pane_id));
        if (pane) return { tab, pane: pane.pane_id };
    }
    return null;
}

/**
 * The first pane of a tab that `--split` may use again: { tab, pane }, or null.
 * An earlier --split opened it, the agent started there has exited (`free`), and
 * it is unfocused, at a bare shell prompt. Never one the user opened.
 */
export function findFreeSplit(tab: herdr.Tab, panes: readonly herdr.Pane[], free = isFreeSplit, idle = atPrompt): Spot | null {
    const pane = panes.find((p) => p.tab_id === tab.tab_id && !p.agent && !p.focused && free(p.pane_id) && !inUse(p) && idle(p.pane_id));
    return pane ? { tab, pane: pane.pane_id } : null;
}

/**
 * True once Herdr sees the agent, false when the shell is back at its prompt.
 * For the bundled sandbox, return null on timeout unless Herdr has identified
 * the requested harness. A custom launcher may hide the agent from Herdr,
 * so without an expected harness a pane still busy at the deadline counts.
 */
export async function agentStarted(
    paneId: string,
    { harness, min = 2500, max = 30_000, every = 500 }: { harness?: string; min?: number; max?: number; every?: number } = {},
): Promise<boolean | null> {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const end = performance.now() + max;
    // The shell needs a moment to start the command at all.
    for (await sleep(Math.min(min, max)); ; await sleep(Math.min(every, end - performance.now()))) {
        if (herdr.shellIdle(paneId)) return false;
        const agent = herdr.getPane(paneId).agent;
        if (agent && (!harness || agent === harness)) return true;
        if (performance.now() >= end) return harness ? null : true;
    }
}

const viewOf = (tab: herdr.Tab): View => ({ id: tab.tab_id, title: tab.label });

/** Find a place for a new agent. Changes nothing yet. */
export function findPlace({ area, beside: at, usable }: PlaceRequest): Place {
    const tabs = herdr.listTabs(area);
    const panes = herdr.listPanes(area);
    const beside = at && { direction: at.direction, pane: at.key, tab: herdr.getTab(herdr.getPane(at.key).tab_id) };
    const reuse = beside
        ? findFreeSplit(beside.tab, panes, (id) => isFreeSplit(id) && usable(id))
        : findEmptyTab(tabs, panes, (id, tab) => isVacated(id, tab) && usable(id));
    const tab = (reuse ?? beside)?.tab;
    return {
        key: reuse?.pane ?? null,
        view: tab ? viewOf(tab) : null,
        would: (title) =>
            reuse
                ? `use tab "${reuse.tab.label}" (${reuse.tab.tab_id}), pane ${reuse.pane}`
                : beside
                  ? `split pane ${beside.pane} (${beside.direction}) of tab "${beside.tab.label}" (${beside.tab.tab_id})`
                  : `open tab "${title}"`,
        start: (launch) => start(launch, { area, beside, reuse }),
    };
}

async function start(
    { title, nick, ws, cwd, command, harness, expect, hint = '', seated, launching, failed }: Launch,
    { area, beside, reuse }: { area: string; beside: Beside | null; reuse: Spot | null },
): Promise<Started> {
    let tab: herdr.Tab;
    let pane: string;
    // Making an account or a breakout room takes a while, in which the user may
    // have moved the asker's pane, also to another workspace.
    if (beside) {
        const now = herdr.getPane(beside.pane);
        if (now.workspace_id !== area) throw new Error('the pane to split moved to another workspace while this handoff started; try again');
        beside = { ...beside, pane: now.pane_id, tab: herdr.getTab(now.tab_id) };
    }
    // No agent runs there after all. The caller has an error to throw, which
    // a failure here mustn't replace.
    const nothingRuns = () => {
        try {
            failed(pane);
            if (beside) noteSplitFailed(pane);
        } catch (e) {
            console.error(`kronik: couldn't note that no agent runs in the tab: ${messageOf(e)}`);
        }
    };
    const launch = (commandLine: string) => {
        // Not after: the agent may have renamed its tab by then.
        noteTitle(pane, title);
        launching({ host: herdr.HERDR, key: pane, view: tab.tab_id });
        // In the asker's tab, only another --split may use the pane again.
        // Noted now, so that the hook for the agent's exit always finds it.
        try {
            if (beside) noteSplit(pane);
        } catch (e) {
            console.error(`kronik: couldn't note that --split opened the pane: ${messageOf(e)}`);
        }
        try {
            herdr.runInPane(pane, commandLine);
        } catch (e) {
            nothingRuns();
            throw e;
        }
    };
    if (reuse) {
        ({ tab, pane } = reuse);
        // An agent may have started in another of its panes since it was picked.
        if (!beside && panesInUse(tab).some((p) => p.pane_id !== pane)) {
            throw new Error(`an agent started in tab "${tab.label}" while this handoff did; try again`);
        }
        // The user may have moved to the pane since, or moved it.
        const now = herdr.getPane(pane);
        if (now.focused || (beside && now.tab_id !== beside.tab.tab_id)) {
            throw new Error(`pane ${pane} ${now.focused ? 'has the focus now' : "is no longer in the asker's tab"}, so this handoff didn't use it; try again`);
        }
        seated(pane);
        // Another handoff may have taken the pane since it was picked.
        if (!herdr.shellIdle(pane) || herdr.getPane(pane).agent) {
            throw new Error(`${beside ? `pane ${pane}` : `tab "${tab.label}"`} was taken while this handoff started; try again`);
        }
        // The user may have left a command half typed, which the shell's
        // state doesn't show: Ctrl-C drops it, in any line editing mode. The
        // terminal flushes its input when it handles ^C, so wait for that
        // before typing.
        herdr.sendKeys(pane, 'ctrl+c');
        await new Promise((r) => setTimeout(r, 300));
        // Its shell may be anywhere; Claude's --worktree needs the repo.
        launch(`cd ${shq(cwd)} && ${command}`);
    } else if (beside) {
        tab = beside.tab;
        pane = herdr.splitPane(beside.pane, { direction: beside.direction, cwd }).pane_id;
        try {
            seated(pane);
        } catch (e) {
            nothingRuns();
            throw e;
        }
        launch(command);
    } else {
        const made = herdr.createTab({ workspaceId: area, cwd, label: title });
        tab = made.tab;
        pane = made.root_pane.pane_id;
        seated(pane);
        launch(command);
    }
    const started = await agentStarted(pane, { harness: expect });
    if (!started) {
        // Exited: an agent the user runs there later starts its own run.
        if (started === false) nothingRuns();
        else if (beside) forgetSplit(pane);
        const reason = started === null ? `Herdr did not detect ${harness} before the timeout` : `${harness} exited during startup`;
        throw new Error(`${reason} in ${beside ? `pane ${pane} of tab "${tab.label}"` : `tab "${title}"`}.${hint} Its pane shows:\n${herdr.readPane(pane)}`);
    }
    // The agent has started: nothing after this may fail the handoff, or a
    // retry would start a second one.
    try {
        // A tab an agent exited from still shows that agent's task.
        // Unless the agent has another title by now, or shares the tab.
        if (reuse && !beside) {
            const seat = { key: pane, view: tab.tab_id, area: tab.workspace_id };
            tab = { ...tab, label: giveTitle({ seat, ws, nick }, titleOf(pane, nick) ?? title) };
        }
        if (beside) {
            // As for any agent that starts in a split: the user's own title stays.
            refreshTitle(tab.tab_id);
            tab = herdr.getTab(tab.tab_id);
        }
    } catch (e) {
        console.error(`kronik: the handoff worked, but the tab couldn't be renamed: ${messageOf(e)}`);
    }
    try {
        if (!beside) noteStarted(pane);
    } catch (e) {
        console.error(`kronik: the handoff worked, but Kronik couldn't note it: ${messageOf(e)}`);
    }
    return {
        key: pane,
        view: viewOf(tab),
        where: `tab "${beside ? tab.label : title}" (${tab.tab_id}), ${beside && !reuse ? 'new ' : ''}pane ${pane}`,
    };
}
