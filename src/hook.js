// What the Herdr plugin's startup and event hooks run: `kronik hook`, with the
// event in HERDR_PLUGIN_EVENT and its payload in HERDR_PLUGIN_EVENT_JSON.

import { spawnSync } from 'node:child_process';
import * as herdr from './herdr.js';
import { loadConfig } from './config.js';
import { ensureRelay, deliverIfIdle } from './relay.js';
import { bridgeStatus, agentGone } from './status.js';
import { allAgents, closedPanes, forgetPanes } from './agents.js';
import { assignRunning, convertRecords, movedWithAgent, panesWithAccounts } from './accounts.js';
import { refreshShared, refreshTitle } from './titles.js';
import { ensureRuns, endRuns, moveRun } from './runs.js';

const onPath = (cmd) => spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0;

/** At startup: tell the user what's missing, then start the relay. */
function startup() {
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
        if (panes.length) endRuns((run) => running.has(run.pane));
    } catch {
        // As above.
    }
}

/**
 * A pane moved to another tab, and `pane` says where. In another workspace it
 * has a new id, and the agents that start in it are that workspace's. The one
 * that runs there still goes by what it was started with.
 */
function paneMoved({ previous_pane_id: was, pane }) {
    if (was && was !== pane.pane_id) {
        const known = panesWithAccounts().some(([id]) => id === was);
        if (movedWithAgent(was)) endRuns((run) => run.pane !== was);
        else agentGone({ paneId: was });
        assignRunning();
        ensureRuns(allAgents());
        if (known && pane.agent) herdr.notify('Kronik: restart the agent you moved', 'It still has the name and XMPP account it got in the other workspace.');
    } else moveRun(pane.pane_id, pane.tab_id);
    refreshShared(); // The tab it left.
    refreshTitle(pane.tab_id);
}

export function runHook(event = process.env.HERDR_PLUGIN_EVENT, json = process.env.HERDR_PLUGIN_EVENT_JSON) {
    if (!Object.keys(loadConfig().workspaces).length) return; // Not set up anywhere.
    try {
        convertRecords();
    } catch (e) {
        // Tried again next time: the rest, such as starting the relay, goes on.
        console.error(`kronik: could not convert the records of an earlier version: ${e.message}`);
    }
    if (event === 'startup') return startup();

    const data = json ? (JSON.parse(json).data ?? {}) : {};
    if (event === 'tab.closed') return data.tab_id && agentGone({ tabId: data.tab_id });
    const pane = data.pane_id ?? data.pane?.pane_id;
    if (!pane) return;
    switch (event) {
        case 'pane.agent_status_changed': {
            ensureRelay();
            const agent = bridgeStatus(pane, data.agent_status);
            if (agent && (data.agent_status === 'idle' || data.agent_status === 'done')) {
                deliverIfIdle(agent.account, pane);
            }
            return;
        }
        case 'pane.agent_detected':
            if (data.released) return agentGone({ paneId: pane, exited: true });
            ensureRelay();
            for (const refused of assignRunning()) {
                const { error } = refused;
                // Once per start of an agent there, unlike the relay.
                if (refused.pane.pane_id === pane) herdr.notify('Kronik: no XMPP account for this agent', error.message);
            }
            ensureRuns(allAgents());
            refreshTitle(herdr.getPane(pane).tab_id);
            return;
        case 'pane.moved':
            return paneMoved(data);
        case 'pane.closed':
            agentGone({ paneId: pane });
            return;
    }
}
