// `kronik setup [<workspace>]`: the sandbox only (see setup-workspace.js for the
// rest). It gives the workspace's entry in Kronik's config a `sandbox` block, if it
// has none, so its handed off agents start with `kronik sandbox`. The user fills
// the block in: directories and opt-ins (see config.js). The dirs the user's
// skill links lead to are filled in, for the user to check.

import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import * as herdr from './herdr.js';
import { configDir, loadConfig, workspaceConfig, notSetUp, addWorkspaceSandbox } from './config.js';

/** The config entry's key: the one named, else this Herdr workspace's. */
function entryFor(name, config) {
    if (name !== undefined) return name; // addWorkspaceSandbox checks it.
    const id = herdr.ownWorkspaceId();
    if (!id) throw new Error('not in a Herdr workspace: name the workspace to set up');
    const workspace = herdr.getWorkspace(id);
    const ws = workspaceConfig(config, workspace);
    if (!ws) throw new Error(`${notSetUp(config, workspace)}; add it to ${join(configDir(), 'config.json')} first`);
    return ws.label;
}

const SKILLS = ['.claude/skills', '.codex/skills', '.agents/skills', '.config/opencode/skills', '.config/crush/skills'];

/**
 * The dirs holding the skills that links in the harnesses' skills dirs lead
 * to, or that such a dir itself links to, outside those dirs, which the
 * sandbox knows. Only a target with a SKILL.md counts, since a sandboxed agent
 * may have made the link.
 */
export function linkedSkillDirs(home = homedir()) {
    const known = SKILLS.map((s) => join(realpathSync(home), s));
    const roots = SKILLS.map((s) => join(home, s));
    if (process.env.CLAUDE_CONFIG_DIR) roots.push(join(process.env.CLAUDE_CONFIG_DIR, 'skills'));
    const dirs = new Set();
    const add = (dir) => {
        // A skill right in $HOME would list all of it.
        if (known.includes(dir) || `${realpathSync(home)}/`.startsWith(`${dir === '/' ? '' : dir}/`)) return;
        dirs.add(dir);
    };
    for (const root of roots) {
        let entries = [];
        try {
            entries = readdirSync(root, { withFileTypes: true });
        } catch {
            // This harness has none.
        }
        const skills = entries.filter((e) => existsSync(join(root, e.name, 'SKILL.md')));
        if (skills.length && lstatSync(root).isSymbolicLink()) add(realpathSync(root));
        for (const e of skills) if (e.isSymbolicLink()) add(dirname(realpathSync(join(root, e.name))));
    }
    return [...dirs].sort();
}

/** Give the workspace a sandbox block. Returns { workspace, file, added, skillDirs, launcher }. */
export function setupSandbox(name) {
    const key = entryFor(name, loadConfig());
    return { workspace: key, file: join(configDir(), 'config.json'), ...addWorkspaceSandbox(key, linkedSkillDirs()) };
}
