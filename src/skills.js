// Where each harness reads skills, and Kronik's own skills there, which
// `kronik setup` links into them.

import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onPath } from './exec.js';
import { isDir, isLink } from './paths.js';

const SHARED = '.agents/skills';
/**
 * The harnesses Kronik hands off to, by command: `name` is how users know it,
 * `dir` where it keeps its config by default, and `config` where it does now.
 * It reads skills there, in `also` in the home directory, and in `project` in
 * the one it runs in.
 */
export const HARNESSES = {
    claude: { name: 'Claude Code', dir: '.claude', config: (e) => e.CLAUDE_CONFIG_DIR, also: [], project: ['.claude/skills'] },
    codex: { name: 'Codex', dir: '.codex', config: (e) => e.CODEX_HOME, also: [SHARED], project: [SHARED] },
    opencode: {
        name: 'OpenCode',
        dir: '.config/opencode',
        config: (e) => e.XDG_CONFIG_HOME && join(e.XDG_CONFIG_HOME, 'opencode'),
        also: ['.claude/skills', SHARED],
        project: ['.opencode/skills', '.claude/skills'],
    },
};
const OURS = ['coordination', 'handoff'];
/** The directory of this Kronik's skills, which its sandbox always mounts. */
export const KRONIK_SKILLS = fileURLToPath(new URL('../skills', import.meta.url));

/** Every user-level skills dir of a harness, Crush's too, where they are by default. */
export const defaultSkillDirs = (home) => [...Object.values(HARNESSES).map((h) => `${h.dir}/skills`), SHARED, '.config/crush/skills'].map((d) => join(home, d));

/** The directory a harness keeps its config in. */
export const configDirOf = (harness) => HARNESSES[harness].config(process.env) || join(homedir(), HARNESSES[harness].dir);

/** The skills dir that is a harness's own. */
export const ownSkillDir = (harness) => join(configDirOf(harness), 'skills');

/** The user-level dirs a harness reads skills from. */
export const skillDirs = (harness) => [ownSkillDir(harness), ...HARNESSES[harness].also.map((d) => join(homedir(), d))];

/** Whether a harness is there: its command, or the directory it keeps its config in. */
export const harnessInstalled = (harness) => Boolean(onPath(harness, process.env.PATH)) || isDir(configDirOf(harness));

/** Whether a link that leads nowhere was to the skill of a Kronik, or a worktree of it, that moved or went with its Node version. */
const wasKroniks = (link, name) =>
    isLink(link) && !existsSync(link) && /\/kronik(\/\.claude\/worktrees\/[^/]+)?\/skills\/([^/]+)$/.exec(resolve(dirname(link), readlinkSync(link)))?.[2] === name;

/** A path that an agent may have written, without what a terminal would act on. */
export const printable = (path) => path.replace(/[\p{Cc}\p{Cf}]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

/** Why what is at `path` isn't this Kronik's skill. */
function otherSkill(path) {
    let what = 'is there already';
    if (isLink(path)) what = existsSync(path) ? `leads to ${printable(realpathSync(path))}` : `leads to ${printable(readlinkSync(path))}, which isn't there`;
    return `${path} ${what}, so it was left as it is. To use this Kronik's skill, remove it and run this again`;
}

/**
 * Link Kronik's skills into the skills dir of each harness that is installed,
 * where it doesn't find them yet. Returns { lines, problems, ok }, with `ok`
 * when every one has them now, and there is one.
 */
export function installSkills() {
    const lines = [];
    const problems = new Set(); // Harnesses share dirs, so one can come up twice.
    const installed = Object.keys(HARNESSES).filter(harnessInstalled);
    if (!installed.length) lines.push(`Found no ${Object.values(HARNESSES).map((h) => h.name).join(', ')} to give Kronik's skills to. Run this again once you have one.`);
    for (const harness of installed) {
        const own = ownSkillDir(harness);
        const linked = [];
        for (const name of OURS) {
            const target = join(KRONIK_SKILLS, name);
            const link = join(own, name);
            try {
                const there = skillDirs(harness).map((d) => join(d, name)).filter((p) => lstatSync(p, { throwIfNoEntry: false }) && !wasKroniks(p, name));
                if (there.some((p) => existsSync(p) && realpathSync(p) === target)) continue;
                if (there.length) {
                    problems.add(otherSkill(there[0]));
                    continue;
                }
                mkdirSync(own, { recursive: true });
                // Only a dangling link of Kronik's can be there. Some Node versions' rmSync leaves those.
                if (isLink(link)) unlinkSync(link);
                symlinkSync(target, link);
                linked.push(name);
            } catch (e) {
                problems.add(`couldn't link the ${name} skill for ${HARNESSES[harness].name}: ${e.message}`);
            }
        }
        if (linked.length) lines.push(`Linked the ${linked.join(' and ')} skill${linked.length > 1 ? 's' : ''} into ${own}, for ${HARNESSES[harness].name}.`);
    }
    return { lines, problems: [...problems], ok: installed.length > 0 && !problems.size };
}
