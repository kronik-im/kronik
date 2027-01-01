// Which of the config's workspaces a Herdr workspace is: the entry with its
// label. Kronik pins each workspace's Herdr id to its entry the first time it
// sees it (in $XDG_STATE_HOME/kronik/workspaces/), so renaming the workspace in
// Herdr afterwards keeps the entry.

import * as herdr from './herdr.js';
import { readRecords, recordFile, removeRecord, workspaceSettings, writeState, type Config, type WorkspaceSettings } from '../config.js';

/** A Herdr workspace, as far as its config entry depends on it. */
type HerdrWorkspace = Pick<herdr.Workspace, 'workspace_id' | 'label'>;
type Live = readonly Pick<herdr.Workspace, 'workspace_id'>[];

/**
 * Which config entry a Herdr workspace uses, by the workspace's id or label.
 * Pure: `pins` maps workspace ids to config keys, and comes back updated.
 *
 * A workspace keeps the entry it was pinned to, so renaming it in Herdr
 * changes nothing. One with no pin matches by label, and is then pinned. While
 * the workspace an entry is pinned to exists, no other one may take that entry
 * by label: two workspaces on one entry would share its XMPP accounts.
 *
 * `live` is the ids of the workspaces Herdr has now, or null when that isn't
 * known. When known, pins to other ids are dropped, so that an id Herdr hands
 * out again doesn't inherit a closed workspace's entry. The `heldBy` returned
 * is the id of the workspace holding the entry this one's label names.
 */
export function resolveWorkspace(
    config: Config,
    workspace: HerdrWorkspace | null,
    pins: Record<string, string>,
    live: ReadonlySet<string> | null,
): { key: string | null; pins: Record<string, string>; heldBy?: string } {
    const has = (key: string) => typeof key === 'string' && Object.hasOwn(config.workspaces, key);
    const kept = Object.fromEntries(Object.entries(pins).filter(([k, v]) => has(v) && (!live || live.has(k))));
    if (!workspace) return { key: null, pins: kept };
    const { workspace_id: id, label } = workspace;
    if (kept[id]) return { key: kept[id], pins: kept };
    if (!has(label)) return { key: null, pins: kept };
    const holder = Object.keys(kept).find((k) => kept[k] === label);
    if (holder) return { key: null, pins: kept, heldBy: holder };
    return { key: label, pins: { ...kept, [id]: label } };
}

/**
 * The settings of a Herdr workspace ({ workspace_id, label }), or null when
 * Kronik doesn't apply there. `label` is the config entry's key, which is the
 * workspace's label when it was first seen: a later rename doesn't change it,
 * nor the accounts it gives. `live` is Herdr's list of workspaces, fetched
 * when not given.
 */
export function workspaceConfig(config: Config, workspace: HerdrWorkspace | null, { live }: { live?: Live } = {}): WorkspaceSettings | null {
    const { key } = pinWorkspace(config, workspace, live);
    return key === null ? null : workspaceSettings(config, key);
}

/** Why Kronik doesn't apply in a Herdr workspace, for an error message. */
export function notSetUp(config: Config, workspace: HerdrWorkspace | null, { live }: { live?: Live } = {}): string {
    const label = workspace?.label ?? '(none)';
    const { heldBy } = pinWorkspace(config, workspace, live);
    if (heldBy) return `Kronik's entry "${label}" belongs to another Herdr workspace (${heldBy}), so it isn't set up for this one`;
    return `Kronik isn't set up for workspace "${label}"`;
}

// One file per pinned workspace, workspaces/<id>.json holding its entry's key,
// so that a change is one atomic rename and no lock is needed: the relay,
// hooks and commands write at once, but each only for the workspaces it sees.
const PIN_DIR = 'workspaces';

function readPins(): Record<string, string> {
    return Object.fromEntries(readRecords(PIN_DIR).filter((r): r is [string, string] => typeof r[1] === 'string'));
}

function pinWorkspace(config: Config, workspace: HerdrWorkspace | null, live?: Live) {
    const pins = readPins();
    const result = resolveWorkspace(config, workspace, pins, liveIds(live));
    try {
        for (const [id, key] of Object.entries(result.pins)) if (pins[id] !== key) writeState(recordFile(PIN_DIR, id), key);
        for (const id of Object.keys(pins)) if (!(id in result.pins)) removeRecord(PIN_DIR, id);
    } catch {
        // A state dir we can't write, as in some sandboxes: the lookup stands, unsaved.
    }
    return result;
}

function liveIds(live?: Live): Set<string> | null {
    try {
        return new Set((live ?? herdr.listWorkspaces()).map((w) => w.workspace_id));
    } catch {
        return null; // Can't tell: keep every pin.
    }
}
