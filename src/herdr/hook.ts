// What the Herdr plugin's startup and event hooks run: `kronik hook`, with the
// event in HERDR_PLUGIN_EVENT and its payload in HERDR_PLUGIN_EVENT_JSON.

import { spawnSync } from 'node:child_process';
import * as herdr from './herdr.js';
import { HERDR } from './herdr.js';
import { loadConfig } from '../config.js';
import { ensureRelay } from '../relay.js';
import { deliverIfIdle } from '../delivery.js';
import { isIdle } from '../host.js';
import { messageOf } from '../json.js';
import { bridgeStatus, logOut } from '../status.js';
import { allAgents } from '../agents.js';
import { assignRunning, keyOfAccount, movedWithAgent, noteExited, seatsWithAccounts } from '../accounts.js';
import { ensureRuns, endRuns, moveRun } from '../runs.js';
import { herdrHost } from './host.js';
import { closedPanes, forgetPanes, forgetTitle, freeSplit, markVacated, panesInUse, stateOf } from './panes.js';
import { refreshShared, refreshTitle } from './titles.js';

const warn = (msg: string) => process.stderr.write(`kronik: ${msg}\n`);

const onPath = (cmd: string) => spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0;

/** At startup: tell the user what's missing, then start the relay. */
function startup(): void {
    const missing = ['kronik', 'converse'].filter((c) => !onPath(c));
    if (missing.length) {
        const pkgs = missing.map((c) => (c === 'converse' ? '@converse/cli' : c)).join(' ');
        herdr.notify('Kronik needs setting up', `Run: npm install -g ${pkgs}`);
        console.error(`kronik: not on PATH: ${missing.join(', ')}. Run: npm install -g ${pkgs}`);
    }
    if (!missing.includes('converse')) ensureRelay();
    // A Herdr restart may lose panes without saying so.
    try {
        forgetPanes(closedPanes());
    } catch {
        // Herdr can't say: keep them.
    }
    // Nor does it say that the agents in them are gone.
    try {
        const panes = herdr.listPanes();
        const running = new Set(panes.filter((p) => p.agent).map((p) => p.pane_id));
        if (panes.length) endRuns(HERDR, (run) => running.has(run.key));
    } catch {
        // As above.
    }
}

/**
 * A pane moved to another tab, and `pane` says where. In another workspace it
 * has a new id, and the agents that start in it are that workspace's. The one
 * that runs there still goes by what it was started with.
 */
function paneMoved(was: string | null | undefined, pane: herdr.Pane): void {
    if (was && was !== pane.pane_id) {
        const known = seatsWithAccounts(HERDR).some(([id]) => id === was);
        if (movedWithAgent(was)) endRuns(HERDR, (run) => run.key !== was);
        else agentGone({ paneId: was });
        assignRunning();
        ensureRuns(allAgents());
        if (known && pane.agent) herdr.notify('Kronik: restart the agent you moved', 'It still has the name and XMPP account it got in the other workspace.');
    } else moveRun(pane.pane_id, pane.tab_id);
    refreshShared(); // The tab it left.
    refreshTitle(pane.tab_id);
}

/**
 * An agent's pane or tab closed, or (`exited`) its agent exited and left the
 * pane's shell: log its account out, so the room stops showing it as there.
 * When the agent exited, its pane keeps its name, and is noted as one a
 * handoff may use again; when it closed, all that is kept of it goes.
 */
export function agentGone({ paneId, tabId, exited = false }: { paneId?: string; tabId?: string; exited?: boolean }): void {
    // Herdr sends no pane.closed for the panes of a tab that closed, and
    // nothing at all for some.
    let closed = new Set<string>();
    try {
        closed = closedPanes(tabId);
    } catch (e) {
        if (!paneId) throw e;
        warn(`could not look for other panes that closed: ${messageOf(e)}`);
    }
    const gone = new Set(paneId ? [paneId, ...closed] : closed);
    // First: once its pane is marked vacated, a handoff may start the next run.
    endRuns(HERDR, (run) => !gone.has(run.key));
    // Also one that is marked as exited already: that may be an earlier agent's
    // exit, or a failed handoff's, which logs nothing out.
    const left = seatsWithAccounts(HERDR).filter(([id]) => gone.has(id));
    if (exited && paneId) {
        // Before the slow logout, or it could undo the start of an agent the
        // user runs there next.
        try {
            forgetTitle(paneId);
            noteExited(paneId);
        } catch (e) {
            warn(`could not note that the agent in ${paneId} exited: ${messageOf(e)}`);
        }
    }
    try {
        refreshShared();
    } catch (e) {
        warn(`could not update the titles of shared tabs: ${messageOf(e)}`);
    }
    for (const [id, { account }] of left) {
        // Another pane may have the account already, and an agent logged in.
        if ([null, id].includes(keyOfAccount(account))) logOut(account);
    }
    forgetPanes(exited ? closed : gone);
    if (!exited || !paneId) return;
    try {
        freeSplit(paneId);
    } catch (e) {
        warn(`could not note that --split may use ${paneId} again: ${messageOf(e)}`);
    }
    try {
        const tab = herdr.getTab(herdr.getPane(paneId).tab_id);
        // Not while another agent runs in the tab: that one is the user's to
        // look at, and its title no sign that the tab is free.
        markVacated(paneId, panesInUse(tab).some((p) => p.pane_id !== paneId) ? undefined : tab.label);
    } catch {
        // The pane went too.
    }
}

export function runHook(event = process.env.HERDR_PLUGIN_EVENT, json = process.env.HERDR_PLUGIN_EVENT_JSON): void {
    if (!Object.keys(loadConfig().workspaces).length) return; // Not set up anywhere.
    if (event === 'startup') return startup();

    const data: herdr.EventData = json ? herdr.eventData(json) : {};
    if (event === 'tab.closed') {
        if (data.tab_id) agentGone({ tabId: data.tab_id });
        return;
    }
    const pane = data.pane_id ?? data.pane?.pane_id;
    if (!pane) return;
    switch (event) {
        case 'pane.agent_status_changed': {
            ensureRelay();
            const state = stateOf(data.agent_status);
            const agent = bridgeStatus(herdrHost, pane, state);
            if (agent && isIdle(state)) {
                deliverIfIdle(agent.account, herdrHost, pane);
            }
            return;
        }
        case 'pane.agent_detected':
            if (data.released) return agentGone({ paneId: pane, exited: true });
            ensureRelay();
            for (const refused of assignRunning()) {
                const { error } = refused;
                // Once per start of an agent there, unlike the relay.
                if (refused.seat.key === pane) herdr.notify('Kronik: no XMPP account for this agent', error.message);
            }
            ensureRuns(allAgents());
            refreshTitle(herdr.getPane(pane).tab_id);
            return;
        case 'pane.moved':
            if (!data.pane) throw new Error("Herdr's event doesn't say where the pane moved to");
            return paneMoved(data.previous_pane_id, data.pane);
        case 'pane.closed':
            agentGone({ paneId: pane });
            return;
    }
}
