// Where each harness reads skills, and the skills that `kronik setup` links
// there: Kronik's own, and the one that comes with the converse command.

import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliSkill } from './converse.js';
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
/** The skill in converse's package, whose directory there is called `skill`. */
const CONVERSE_SKILL = 'converse-cli';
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

/**
 * Where a link that setup made may lead, by the skill's name: into a Kronik, or
 * a worktree of it, or into converse's package or its checkout.
 */
const MADE = {
    ...Object.fromEntries(OURS.map((name) => [name, new RegExp(`/kronik(/\\.claude/worktrees/[^/]+)?/skills/${name}$`)])),
    [CONVERSE_SKILL]: /\/(@converse|src)\/cli\/skill$/,
};

/** Whether a link leads nowhere and was setup's, to a skill that moved or went with its Node version. */
const wasLinked = (link, name) => isLink(link) && !existsSync(link) && MADE[name].test(resolve(dirname(link), readlinkSync(link)));

/** Whether `path` is the skill in an installed converse package, of whatever Node version, and not in a checkout. */
export const inConversePackage = (path) => path.endsWith('/@converse/cli/skill');

/** Whether a link leads to the skill of another installed converse than the one at `target`. */
const toOtherConverse = (link, target) => isLink(link) && existsSync(link) && inConversePackage(realpathSync(link)) && realpathSync(link) !== target;

/** A path that an agent may have written, without what a terminal would act on. */
export const printable = (path) => path.replace(/[\p{Cc}\p{Cf}]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

/** Why what is at `path` isn't the skill that setup would link, which is `whose`. */
function otherSkill(path, whose) {
    let what = 'is there already';
    if (isLink(path)) what = existsSync(path) ? `leads to ${printable(realpathSync(path))}` : `leads to ${printable(readlinkSync(path))}, which isn't there`;
    return `${path} ${what}, so it was left as it is. To use ${whose} skill, remove it and run this again`;
}

/**
 * Link Kronik's skills, and the one that comes with the converse command, into
 * the skills dir of each harness that is installed, where it doesn't find them
 * yet. Any converse-cli skill will do, such as one from a checkout, but a link
 * into another installed converse, as after a change of Node version, is
 * moved to this one. Returns
 * { lines, problems, ok }, with `ok` when every one has them now, and there is
 * one. Without a converse command, its skill doesn't count.
 */
export function installSkills() {
    const lines = [];
    const problems = new Set(); // Harnesses share dirs, so one can come up twice.
    const installed = Object.keys(HARNESSES).filter(harnessInstalled);
    if (!installed.length) lines.push(`Found no ${Object.values(HARNESSES).map((h) => h.name).join(', ')} to give Kronik's skills to. Run this again once you have one.`);
    const converse = cliSkill();
    const skills = OURS.map((name) => ({ name, target: join(KRONIK_SKILLS, name), whose: "this Kronik's" }));
    if (converse) skills.push({ name: CONVERSE_SKILL, target: converse.dir, whose: "converse's", any: true });
    let unfound = false;
    for (const harness of installed) {
        const own = ownSkillDir(harness);
        const linked = [];
        for (const { name, target, whose, any } of skills) {
            const link = join(own, name);
            try {
                // A link that setup made and that is out of date doesn't count.
                const stale = (p) => wasLinked(p, name) || (any && target && toOtherConverse(p, target));
                const there = skillDirs(harness).map((d) => join(d, name)).filter((p) => lstatSync(p, { throwIfNoEntry: false }) && !stale(p));
                if (there.some((p) => (any ? existsSync(join(p, 'SKILL.md')) : existsSync(p) && realpathSync(p) === target))) continue;
                if (!target) {
                    unfound = true;
                    continue;
                }
                if (there.length) {
                    problems.add(otherSkill(there[0], whose));
                    continue;
                }
                mkdirSync(own, { recursive: true });
                // Only a stale link can be there. Some Node versions' rmSync leaves those.
                if (isLink(link)) unlinkSync(link);
                symlinkSync(target, link);
                linked.push(name);
            } catch (e) {
                problems.add(`couldn't link the ${name} skill for ${HARNESSES[harness].name}: ${e.message}`);
            }
        }
        if (linked.length) lines.push(`Linked the ${new Intl.ListFormat('en-GB').format(linked)} skill${linked.length > 1 ? 's' : ''} into ${own}, for ${HARNESSES[harness].name}.`);
    }
    if (unfound) lines.push(`Found no ${CONVERSE_SKILL} skill to link: ${converse.cli} isn't in a @converse/cli package that has one. Agents can use \`converse --help\` instead.`);
    return { lines, problems: [...problems], ok: installed.length > 0 && !problems.size && !unfound };
}
