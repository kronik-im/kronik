// What the Herdr plugin's startup and event hooks run: `kronik hook`, with the
// event in HERDR_PLUGIN_EVENT and its payload in HERDR_PLUGIN_EVENT_JSON.

import { spawnSync } from 'node:child_process';
import * as herdr from './herdr.js';
import { loadConfig } from './config.js';
import { ensureRelay, deliverIfIdle } from './relay.js';
import { bridgeStatus, agentGone } from './status.js';
import { allAgents, dropVacated } from './agents.js';
import { assignRunning, freeTabs } from './accounts.js';
import { ensureRuns, endRuns } from './runs.js';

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
    // A Herdr restart closes tabs without saying so.
    try {
        const live = new Set(herdr.listTabs().map((t) => t.tab_id));
        // No tabs yet: Herdr may not have restored them.
        if (live.size) {
            dropVacated((tab) => live.has(tab));
            freeTabs((tab) => live.has(tab));
        }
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

export function runHook(event = process.env.HERDR_PLUGIN_EVENT, json = process.env.HERDR_PLUGIN_EVENT_JSON) {
    if (!Object.keys(loadConfig().workspaces).length) return; // Not set up anywhere.
    if (event === 'startup') return startup();

    const data = json ? (JSON.parse(json).data ?? {}) : {};
    if (event === 'tab.closed') return data.tab_id && agentGone({ tabId: data.tab_id });
    const pane = data.pane_id;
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
            for (const { tab, error } of assignRunning()) {
                // Once per start of an agent there, unlike the relay.
                if (tab.tab_id === herdr.getPane(pane).tab_id) herdr.notify('Kronik: no XMPP account for this agent', error.message);
            }
            ensureRuns(allAgents());
            return;
        case 'pane.closed':
            agentGone({ paneId: pane });
            return;
    }
}
