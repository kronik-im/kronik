// `kronik setup [<workspace>]`: the sandbox only (see setup-workspace.js for the
// rest). It gives the workspace's entry in Kronik's config a `sandbox` block, if it
// has none, so its handed off agents start with `kronik sandbox`. The user fills
// the block in: directories and opt-ins (see config.js). The dirs the user's
// skill links lead to are filled in, for the user to check.

import { existsSync, lstatSync, readdirSync, realpathSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import * as herdr from './herdr.js';
import { configDir, loadConfig, addWorkspaceSandbox, type Config } from './config.js';
import { addDir, notSetUp, planDir, sureKeyHere, workspaceConfig } from './workspace.js';
import { cliSkill } from './converse.js';
import { HARNESSES, KRONIK_SKILLS, defaultSkillDirs, inConversePackage, isHarness, ownSkillDir } from './skills.js';

/** The config entry's key: the one named, else that of this Herdr workspace, or outside Herdr of this directory. */
function entryFor(name: string | undefined, config: Config): string {
    if (name !== undefined) return name; // addWorkspaceSandbox checks it.
    if (!herdr.inHerdr()) return sureKeyHere(config);
    const id = herdr.ownWorkspaceId();
    if (!id) throw new Error('not in a Herdr workspace: name the workspace to set up');
    const workspace = herdr.getWorkspace(id);
    const ws = workspaceConfig(config, workspace);
    if (!ws) throw new Error(`${notSetUp(config, workspace)}; add it to ${join(configDir(), 'config.json')} first`);
    return ws.label;
}

/**
 * The dirs holding the skills that links in the harnesses' skills dirs lead
 * to, or that such a dir itself links to, outside those dirs, Kronik's own
 * and converse's package, which the sandbox knows. Only a target with a
 * SKILL.md counts, since a sandboxed agent may have made the link.
 */
export function linkedSkillDirs(): string[] {
    const home = homedir();
    const known = [...defaultSkillDirs(realpathSync(home)), KRONIK_SKILLS];
    const converse = cliSkill()?.dir;
    if (converse) known.push(dirname(converse));
    const roots = new Set([...defaultSkillDirs(home), ...Object.keys(HARNESSES).filter(isHarness).map(ownSkillDir)]);
    const dirs = new Set<string>();
    const add = (dir: string) => {
        // A skill right in $HOME would list all of it.
        if (known.includes(dir) || `${realpathSync(home)}/`.startsWith(`${dir === '/' ? '' : dir}/`)) return;
        dirs.add(dir);
    };
    for (const root of roots) {
        let entries: Dirent[] = [];
        try {
            entries = readdirSync(root, { withFileTypes: true });
        } catch {
            // This harness has none.
        }
        const skills = entries.filter((e) => existsSync(join(root, e.name, 'SKILL.md')));
        if (skills.length && lstatSync(root).isSymbolicLink()) add(realpathSync(root));
        for (const e of skills) {
            const skill = realpathSync(join(root, e.name));
            // With a skill to link, setup moves a link into another converse package to it.
            if (e.isSymbolicLink() && !(converse && inConversePackage(skill))) add(dirname(skill));
        }
    }
    return [...dirs].sort();
}

export type SandboxSetup = ReturnType<typeof addWorkspaceSandbox> & { workspace: string; file: string };

/** Give the workspace a sandbox block, unless the user turned its sandbox off. */
export function setupSandbox(name?: string): SandboxSetup {
    const config = loadConfig();
    const key = entryFor(name, config);
    // Before anything is written, for setupDir(). An entry that isn't there fails below.
    if (Object.hasOwn(config.workspaces, key)) planDir(config, key);
    return { workspace: key, file: join(configDir(), 'config.json'), ...addWorkspaceSandbox(key, linkedSkillDirs()) };
}

/** Add the repo this runs in to the "dirs" of the workspace, which must exist, if it isn't there. */
export function setupDir(key: string): { lines: string[]; problems: string[]; hint?: string } {
    const config = loadConfig();
    const { add, problems, hint } = planDir(config, key);
    return { lines: add ? [addDir(config, key, add)] : [], problems, hint };
}
