// Herdr as a host for Kronik's agents: a seat is a pane, a view is a tab, and
// an area is a Herdr workspace. See ../host.ts for what each part is to do.

import * as herdr from './herdr.js';
import { CommandError } from '../exec.js';
import type { Config } from '../config.js';
import { HostUnreachableError, type Host, type HostWorkspace } from '../host.js';
import { messageOf } from '../json.js';
import { panesInUse, seatOf, titleOf } from './panes.js';
import { findPlace } from './start.js';
import { giveTitle, refreshShared } from './titles.js';
import { notSetUp, workspaceConfig } from './workspace.js';

/** Ask Herdr. Whatever goes wrong with that, nothing is known then. */
function ask<T>(fn: () => T): T {
    try {
        return fn();
    } catch (e) {
        throw e instanceof HostUnreachableError ? e : new HostUnreachableError(messageOf(e), { cause: e });
    }
}

/** The same for one pane or workspace: null when Herdr answers, but doesn't have it. */
function askOfOne<T>(fn: () => T): T | null {
    return ask(() => {
        try {
            return fn();
        } catch (e) {
            if (e instanceof CommandError && herdr.serverUp()) return null;
            throw e;
        }
    });
}

function ownPaneId(): string {
    const id = process.env.HERDR_PANE_ID;
    if (!herdr.inHerdr() || !id) throw new Error('not in a Herdr pane');
    return id;
}

/** Whether the pane's own shell started this process: an agent would stand between the two. */
function typedInShell(paneId: string): boolean {
    try {
        return !herdr.getPane(paneId).agent && herdr.shellPid(paneId) === process.ppid;
    } catch {
        return false; // Herdr can't say.
    }
}

/** In Herdr, all in one of its workspaces is in the same one of the config's. */
function workspaceIn(config: Config, id: string): HostWorkspace {
    const workspace = askOfOne(() => herdr.getWorkspace(id));
    if (!workspace) throw new Error(`Herdr has no workspace ${id} any more`);
    const key = workspaceConfig(config, workspace)?.label ?? null;
    return { name: workspace.label, key, problem: key === null ? notSetUp(config, workspace) : null };
}

export const herdrHost: Host = {
    name: herdr.HERDR,
    title: 'Herdr',
    hasWorkspaces: true,

    here: herdr.inHerdr,
    ownKey: ownPaneId,
    speaker() {
        const id = ownPaneId();
        if (!typedInShell(id)) return { key: id, agent: true };
        // It is for the one agent beside it in the tab, if there is one, else
        // for the one that exited there.
        const pane = herdr.getPane(id);
        const beside = panesInUse(pane).filter((p) => p.pane_id !== pane.pane_id);
        return { key: beside.length === 1 ? beside[0].pane_id : id, agent: false };
    },
    ownArea: herdr.ownWorkspaceId,
    ownWorkspace(config) {
        const id = herdr.ownWorkspaceId();
        return id === null ? null : { ...workspaceIn(config, id), area: id };
    },

    up: herdr.serverUp,
    seat: (key) => askOfOne(() => seatOf(herdr.getPane(key))),
    seats() {
        const seats = ask(() => herdr.listPanes()).map(seatOf);
        // With no panes at all, Herdr may not have restored them.
        return { seats, complete: seats.length > 0 };
    },
    busy: (key) => askOfOne(() => !herdr.shellIdle(key)) ?? false,
    rootPid: (key) => askOfOne(() => herdr.shellPid(key)),
    workspaceOf: (config, { area }) => workspaceIn(config, area),
    workspacesOf(config, seats) {
        const live = ask(() => herdr.listWorkspaces());
        const keys = new Map(live.map((w) => [w.workspace_id, workspaceConfig(config, w, { live })?.label]));
        return new Map(
            seats.flatMap(({ key, area }) => {
                const workspace = keys.get(area);
                return workspace === undefined ? [] : [[key, workspace] as [string, string]];
            }),
        );
    },

    views: (area) => ask(() => herdr.listTabs(area)).map((t) => ({ id: t.tab_id, title: t.label })),
    viewOf({ view }) {
        const tab = ask(() => herdr.listTabs()).find((t) => t.tab_id === view);
        if (!tab) throw new Error(`Herdr has no tab ${view} any more`);
        return { id: tab.tab_id, title: tab.label };
    },
    setTitle: giveTitle,
    setOwnTitle: (title) => herdr.renameTab(herdr.getPane(ownPaneId()).tab_id, title),
    givenTitle: titleOf,
    refreshTitles: refreshShared,

    place: findPlace,
    notify: herdr.notify,

    terminal: {
        screen(key) {
            const rows = herdr.paneRows(herdr.getPane(key)) ?? 200;
            return herdr.readPane(key, rows, { ansi: true, source: 'recent' });
        },
        prompt: (key, text) => void herdr.promptAgent(key, text),
    },
    opener: herdr.newTabOpener,
};
