// Kronik's config and state. Both live outside Herdr's plugin dirs, since the
// kronik command also runs in agents' tabs, where those aren't set.
//
// $XDG_CONFIG_HOME/kronik/config.json:
//
//   {
//     "workspaces": {
//       "Converse": { "account_prefix": "converse" },
//       "Cashier": { "account_prefix": "cashier", "launcher": "~/bin/cashier.sh" }
//     },
//     "max_tabs": 10
//   }
//
// A workspace is listed by its Herdr label. Kronik does nothing in workspaces
// that aren't listed. Kronik pins each workspace's Herdr id to its entry the
// first time it sees it (in $XDG_STATE_HOME/kronik/workspaces/), so
// renaming the workspace in Herdr afterwards keeps the entry. account_prefix defaults to the label in lowercase, so
// tab 3 of "Converse" is the XMPP account converse-tab-3. launcher, when set,
// starts each agent (`<launcher> <harness> -- <args>`), such as a sandbox.

import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as herdr from './herdr.js';

const xdg = (name, fallback) => process.env[name] || join(homedir(), fallback);

export const configDir = () => process.env.KRONIK_CONFIG_DIR || join(xdg('XDG_CONFIG_HOME', '.config'), 'kronik');
export const stateDir = () => process.env.KRONIK_STATE_DIR || join(xdg('XDG_STATE_HOME', '.local/state'), 'kronik');

/** Where the relay's sockets go: one directory per agent account. */
export function runtimeDir() {
    if (process.env.KRONIK_RUNTIME_DIR) return process.env.KRONIK_RUNTIME_DIR;
    if (process.env.XDG_RUNTIME_DIR) return join(process.env.XDG_RUNTIME_DIR, 'kronik');
    return join(stateDir(), 'run');
}

/**
 * The relay's socket for an agent account, which a launcher reaches by
 * mounting its directory: in the runtime dir the relay says it uses, which
 * may not be this process's.
 */
export const socketPath = (account) => join(readState('relay.json', {}).runtime_dir || runtimeDir(), account, 'sock');

export function loadConfig() {
    let raw = {};
    try {
        raw = JSON.parse(readFileSync(join(configDir(), 'config.json'), 'utf8'));
    } catch (e) {
        if (e.code !== 'ENOENT') throw new Error(`can't read ${join(configDir(), 'config.json')}: ${e.message}`);
    }
    return { workspaces: raw.workspaces ?? {}, max_tabs: raw.max_tabs ?? 10 };
}

/**
 * Which config entry a Herdr workspace uses, by the workspace's id or label.
 * Pure: `pins` maps workspace ids to config keys, and comes back updated.
 *
 * A workspace keeps the entry it was pinned to, so renaming it in Herdr
 * changes nothing. One with no pin matches by label, and is then pinned. While
 * the workspace an entry is pinned to exists, no other one may take that entry
 * by label: two workspaces on one entry would share its XMPP accounts.
 *
 * @param {{ workspaces: object }} config
 * @param {{ workspace_id: string, label: string } | null} workspace
 * @param {Record<string, string>} pins
 * @param {Set<string> | null} live The ids of the workspaces Herdr has now, or
 *   null when that isn't known. When known, pins to other ids are dropped, so
 *   that an id Herdr hands out again doesn't inherit a closed workspace's entry.
 * @returns {{ key: string | null, pins: Record<string, string>, heldBy?: string }}
 *   `heldBy` is the id of the workspace holding the entry this one's label names.
 */
export function resolveWorkspace(config, workspace, pins, live) {
    const has = (key) => typeof key === 'string' && Object.hasOwn(config.workspaces, key);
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
export function workspaceConfig(config, workspace, { live } = {}) {
    const { key } = pinWorkspace(config, workspace, live);
    if (key === null) return null;
    const ws = config.workspaces[key] ?? {};
    const launcher = ws.launcher ? ws.launcher.replace(/^~(?=\/)/, homedir()) : null;
    return { label: key, account_prefix: ws.account_prefix ?? key.toLowerCase(), launcher };
}

/** Why Kronik doesn't apply in a workspace, for an error message. */
export function notSetUp(config, workspace, { live } = {}) {
    const label = workspace?.label ?? '(none)';
    const { heldBy } = pinWorkspace(config, workspace, live);
    if (heldBy) return `Kronik's entry "${label}" belongs to another Herdr workspace (${heldBy}), so it isn't set up for this one`;
    return `Kronik isn't set up for workspace "${label}"`;
}

// One file per pinned workspace, workspaces/<id>.json holding its entry's key,
// so that a change is one atomic rename and no lock is needed: the relay,
// hooks and commands write at once, but each only for the workspaces it sees.
const PIN_DIR = 'workspaces';

function readPins() {
    const pins = {};
    let names = [];
    try {
        names = readdirSync(join(stateDir(), PIN_DIR));
    } catch {
        return pins; // None yet.
    }
    for (const name of names.filter((n) => n.endsWith('.json'))) {
        const key = readState(join(PIN_DIR, name), null);
        if (typeof key === 'string') pins[name.slice(0, -'.json'.length)] = key;
    }
    return pins;
}

function pinWorkspace(config, workspace, live) {
    const pins = readPins();
    const result = resolveWorkspace(config, workspace, pins, liveIds(live));
    try {
        for (const [id, key] of Object.entries(result.pins)) if (pins[id] !== key) writeState(join(PIN_DIR, `${id}.json`), key);
        for (const id of Object.keys(pins)) if (!(id in result.pins)) rmSync(join(stateDir(), PIN_DIR, `${id}.json`), { force: true });
    } catch {
        // A state dir we can't write, as in some sandboxes: the lookup stands, unsaved.
    }
    return result;
}

function liveIds(live) {
    try {
        return new Set((live ?? herdr.listWorkspaces()).map((w) => w.workspace_id));
    } catch {
        return null; // Can't tell: keep every pin.
    }
}

/**
 * Run fn holding a lock file in the state dir, shared by every Kronik
 * process. The lock appears whole, with its holder's pid in it (a hard link
 * to a file already written), and a lock whose holder died is taken over by
 * renaming it away, which only one waiter can do. Where the state dir can't
 * be written, as in some sandboxes, fn runs without it.
 */
export async function withLock(name, fn, { waitMs = 60_000 } = {}) {
    const path = join(stateDir(), name);
    const mine = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
    try {
        mkdirSync(stateDir(), { recursive: true });
        writeFileSync(mine, String(process.pid));
    } catch {
        return fn();
    }
    const until = Date.now() + waitMs;
    try {
        for (;;) {
            try {
                linkSync(mine, path);
                break;
            } catch (e) {
                if (e.code !== 'EEXIST') throw e;
            }
            let holder;
            try {
                holder = readFileSync(path, 'utf8').trim();
            } catch (e) {
                if (e.code === 'ENOENT') continue; // Let go just now.
                throw e;
            }
            if (holder && !alive(Number(holder))) {
                // Rename it away; if it isn't the dead holder's lock any
                // more, another waiter took it over first, so put it back.
                const grave = `${mine}.stale`;
                try {
                    renameSync(path, grave);
                } catch (e) {
                    if (e.code === 'ENOENT') continue;
                    throw e;
                }
                if (readFileSync(grave, 'utf8').trim() !== holder) {
                    try {
                        linkSync(grave, path);
                    } catch {
                        // Someone else holds it now anyway.
                    }
                }
                rmSync(grave, { force: true });
                continue;
            }
            if (Date.now() > until) throw new Error(`another handoff (pid ${holder || '?'}) holds ${path}`);
            await new Promise((r) => setTimeout(r, 200));
        }
        try {
            return await fn();
        } finally {
            rmSync(path, { force: true });
        }
    } finally {
        rmSync(mine, { force: true });
    }
}

function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

export function readState(name, fallback) {
    try {
        return JSON.parse(readFileSync(join(stateDir(), name), 'utf8')) ?? fallback;
    } catch {
        return fallback;
    }
}

/** Write a state file whole, so a reader never sees half of it. */
export function writeState(name, value) {
    const path = join(stateDir(), name);
    mkdirSync(join(path, '..'), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2));
    renameSync(tmp, path);
}
