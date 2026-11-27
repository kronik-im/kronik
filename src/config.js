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
// that aren't listed. account_prefix defaults to the label in lowercase, so
// tab 3 of "Converse" is the XMPP account converse-tab-3. launcher, when set,
// starts each agent (`<launcher> <harness> -- <args>`), such as a sandbox.

import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const xdg = (name, fallback) => process.env[name] || join(homedir(), fallback);

export const configDir = () => process.env.KRONIK_CONFIG_DIR || join(xdg('XDG_CONFIG_HOME', '.config'), 'kronik');
export const stateDir = () => process.env.KRONIK_STATE_DIR || join(xdg('XDG_STATE_HOME', '.local/state'), 'kronik');

export function loadConfig() {
    let raw = {};
    try {
        raw = JSON.parse(readFileSync(join(configDir(), 'config.json'), 'utf8'));
    } catch (e) {
        if (e.code !== 'ENOENT') throw new Error(`can't read ${join(configDir(), 'config.json')}: ${e.message}`);
    }
    return { workspaces: raw.workspaces ?? {}, max_tabs: raw.max_tabs ?? 10 };
}

/** The settings of a workspace by its Herdr label, or null when Kronik doesn't apply there. */
export function workspaceConfig(config, label) {
    if (!label || !Object.hasOwn(config.workspaces, label)) return null;
    const ws = config.workspaces[label] ?? {};
    const launcher = ws.launcher ? ws.launcher.replace(/^~(?=\/)/, homedir()) : null;
    return { label, account_prefix: ws.account_prefix ?? label.toLowerCase(), launcher };
}

export function readState(name, fallback) {
    try {
        return JSON.parse(readFileSync(join(stateDir(), name), 'utf8'));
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
