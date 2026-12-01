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

import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as herdr from './herdr.js';

const xdg = (name, fallback) => process.env[name] || join(homedir(), fallback);

export const configDir = () => process.env.KRONIK_CONFIG_DIR || join(xdg('XDG_CONFIG_HOME', '.config'), 'kronik');
export const stateDir = () => process.env.KRONIK_STATE_DIR || join(xdg('XDG_STATE_HOME', '.local/state'), 'kronik');

/**
 * Where the relay's sockets go, one directory per agent account:
 * /run/user/<uid>/kronik, from the user id rather than the environment, so
 * the relay and whoever starts an agent agree on it. Without that directory,
 * run/ in the state dir. KRONIK_RUNTIME_DIR overrides it, for tests.
 */
export function runtimeDir() {
    if (process.env.KRONIK_RUNTIME_DIR) return process.env.KRONIK_RUNTIME_DIR;
    const run = `/run/user/${process.getuid()}`;
    return existsSync(run) ? join(run, 'kronik') : join(stateDir(), 'run');
}

/** The relay's socket for an agent account, which a launcher reaches by mounting its directory. */
export const socketPath = (account) => join(runtimeDir(), account, 'sock');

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

function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

/** This process's pid namespace, so that a pid is only judged from its own. */
function pidNamespace() {
    try {
        return readlinkSync('/proc/self/ns/pid');
    } catch {
        return 'unknown';
    }
}

// A lock older than this is taken over even when its holder can't be judged
// (from another pid namespace): a handoff takes seconds.
const LOCK_STALE_MS = 5 * 60_000;

/** Is the lock with this content, last changed at mtimeMs, still held? */
function lockHeld(content, mtimeMs) {
    const [pid, ns] = content.split(' ');
    if (ns === pidNamespace() && Number(pid) && !alive(Number(pid))) return false;
    return Date.now() - mtimeMs < LOCK_STALE_MS;
}

/**
 * Run fn holding a lock file in the state dir, shared by every Kronik
 * process. The lock appears whole, holding "<pid> <pid namespace> <nonce>"
 * (a hard link to a file already written). A lock whose holder died is
 * removed under a second lock, `<name>.takeover`, so that two waiters can't
 * both remove it, and a holder removes the lock only while it's still its
 * own. Where the state dir can't be written, as in some sandboxes, fn runs
 * without it.
 */
export async function withLock(name, fn, { waitMs = 60_000 } = {}) {
    const path = join(stateDir(), name);
    const nonce = Math.random().toString(36).slice(2);
    const mine = `${path}.${process.pid}.${nonce}`;
    const content = `${process.pid} ${pidNamespace()} ${nonce}`;
    try {
        mkdirSync(stateDir(), { recursive: true });
        writeFileSync(mine, content);
    } catch {
        return fn();
    }
    const until = Date.now() + waitMs;
    sweepTempFiles(name);
    const read = (p) => {
        try {
            return { content: readFileSync(p, 'utf8').trim(), mtimeMs: statSync(p).mtimeMs };
        } catch (e) {
            if (e.code === 'ENOENT') return null;
            throw e;
        }
    };
    try {
        for (;;) {
            try {
                linkSync(mine, path);
                break;
            } catch (e) {
                if (e.code !== 'EEXIST') throw e;
            }
            const held = read(path);
            if (!held) continue; // Let go just now.
            if (!lockHeld(held.content, held.mtimeMs)) {
                await takeOver(path, held.content, mine, read);
                continue;
            }
            if (Date.now() > until) throw new Error(`another handoff (${held.content.split(' ')[0]}) holds ${path}`);
            await new Promise((r) => setTimeout(r, 200));
        }
        try {
            return await fn();
        } finally {
            try {
                if (read(path)?.content === content) rmSync(path, { force: true });
            } catch {
                // Can't tell; a lock left behind goes stale.
            }
        }
    } finally {
        rmSync(mine, { force: true });
    }
}

/** Remove the temp files of lockers that died before cleaning up. */
function sweepTempFiles(name) {
    let files = [];
    try {
        files = readdirSync(stateDir()).filter((f) => f.startsWith(`${name}.`) && f !== `${name}.takeover`);
    } catch {
        return;
    }
    for (const f of files) {
        const p = join(stateDir(), f);
        try {
            if (!lockHeld(readFileSync(p, 'utf8').trim(), statSync(p).mtimeMs)) rmSync(p, { force: true });
        } catch {
            // Gone already.
        }
    }
}

/** Remove a dead holder's lock, if it's still that one, under the takeover lock. */
async function takeOver(path, deadContent, mine, read) {
    const guard = `${path}.takeover`;
    try {
        linkSync(mine, guard);
    } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        // Another waiter is taking it over; one that died doing so leaves a
        // guard that goes stale quickly.
        const other = read(guard);
        if (other && Date.now() - other.mtimeMs > 10_000) rmSync(guard, { force: true });
        await new Promise((r) => setTimeout(r, 50));
        return;
    }
    try {
        if (read(path)?.content === deadContent) rmSync(path, { force: true });
    } finally {
        rmSync(guard, { force: true });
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
