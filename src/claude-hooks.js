// Kronik's hooks (agent-hooks/) in Claude Code's settings.json, which `kronik
// setup` adds. That file is the user's, so nothing is written there, nor are
// the hooks turned on, unless the user agrees.

import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { flagFile } from '../agent-hooks/session-start.mjs';
import { stateDir } from './config.js';
import { shq } from './handoff.js';
import { isLink } from './paths.js';
import { configDirOf, harnessInstalled, printable } from './skills.js';

const HOOKS = [
    { event: 'SessionStart', matcher: 'startup|resume|clear|compact', script: 'session-start.mjs' },
    { event: 'PostToolUse', matcher: 'Bash', script: 'tab-reminder.mjs' },
];

/** The command that runs a hook, or does nothing where Kronik isn't mounted, as in a sandbox. */
const commandFor = (script) => `f=${shq(fileURLToPath(new URL(`../agent-hooks/${script}`, import.meta.url)))}; [ ! -f "$f" ] || node "$f"`;

const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
/** All a hook runs: a shell command, or a program with its arguments. */
const commandOf = (hook) => [hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])].filter((s) => typeof s === 'string').join(' ');

/** The path that a word of a shell command stands for, or null when it has syntax that shq doesn't write, so there's no telling. */
function pathOf(word) {
    const inHome = /^(~|\$HOME)\//.exec(word)?.[0];
    const quoted = word.slice(inHome?.length ?? 0);
    const bare = quoted.replace(/^'(.*)'$/, (_, p) => p.replaceAll("'\\''", "'"));
    if (quoted !== shq(bare)) return null;
    return inHome ? join(homedir(), bare) : bare;
}

const isScript = (path, script) => isAbsolute(path) && path.endsWith(`/agent-hooks/${script}`);
/** The path that a hook in the form given out here, or the README's of before, runs if it's there. */
const GUARDED = /^f=(.+); \[ ! -f ("?)\$f\2 \] \|\| node \2\$f\2$/;

/** Whether a hook surely runs one of Kronik's scripts, and that is there. */
function works(hook, script) {
    let program = 'node';
    let path;
    let splits = false; // Whether the shell splits the path at its spaces.
    if (hook.args) {
        program = hook.command;
        path = hook.args.length === 1 ? hook.args[0] : null;
    } else {
        const guarded = GUARDED.exec(hook.command);
        let word = guarded?.[1];
        if (!guarded) [, program, word] = /^(\S+) (.+)$/.exec(hook.command) ?? [];
        if (!word) return false;
        splits = guarded ? !guarded[2] : word.startsWith('$HOME');
        const inDouble = /^"(\$HOME(?=\/))?([^"$`\\]*)"$/.exec(word);
        if (inDouble) path = (inDouble[1] ? homedir() : '') + inDouble[2];
        else path = /^'([^']*)'$/.exec(word)?.[1] ?? pathOf(word);
    }
    if (typeof path !== 'string' || (splits && /[\s*?[]/.test(path))) return false;
    const runs = program === 'node' || (typeof program === 'string' && isAbsolute(program) && program.endsWith('/node') && existsSync(program));
    return runs && isScript(path, script) && existsSync(path);
}

/**
 * Whether a hook runs one of Kronik's scripts, in the form given out here or
 * the README's of before, at a path that is gone. Those forms then do nothing
 * and say nothing. In any other, Claude Code shows the error, and what else the
 * command does is the user's.
 */
function leadsNowhere(hook, script) {
    if (hook.args) return false;
    const path = pathOf(GUARDED.exec(hook.command)?.[1] ?? '');
    return path !== null && isScript(path, script) && !existsSync(path);
}

/**
 * Settings with the hooks they lack: { settings, missing, moved, dead, unsure }.
 * `missing` is what was added, as in the file, `moved` the commands that led
 * nowhere, as { event, from, to }, and `dead` those that still do, as
 * { event, command }. `unsure` has the events for which no entry surely
 * works, as { event, script }. No hook may run twice, so an entry of the user's own
 * counts, whatever its path or matcher, and one that leads nowhere is repaired
 * only when none works, and only one for each matcher.
 */
function complete(raw) {
    const settings = structuredClone(raw);
    const missing = {};
    const moved = [];
    const dead = [];
    const unsure = [];
    settings.hooks ??= {};
    for (const { event, matcher, script } of HOOKS) {
        const groups = (settings.hooks[event] ??= []);
        const ours = groups
            .flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : []).map((hook) => ({ hook, on: g.matcher })))
            .filter(({ hook }) => commandOf(hook).includes(`agent-hooks/${script}`));
        const command = commandFor(script);
        const gone = ours.filter(({ hook }) => leadsNowhere(hook, script));
        const repaired = new Set();
        for (const { hook, on } of gone) {
            if (gone.length < ours.length || repaired.has(on)) {
                dead.push({ event, command: hook.command });
                continue;
            }
            moved.push({ event, from: hook.command, to: command });
            hook.command = command;
            repaired.add(on);
        }
        if (ours.length) {
            if (!ours.some(({ hook }) => works(hook, script))) unsure.push({ event, script });
            continue;
        }
        const group = { matcher, hooks: [{ type: 'command', command }] };
        groups.push(group);
        missing[event] = [group];
    }
    return { settings, missing, moved, dead, unsure };
}

/** The settings file: { file, raw, text, indent }, with no text when there is none yet. Throws when it can't be used. */
function readSettings() {
    let file = join(configDirOf('claude'), 'settings.json');
    let text;
    try {
        file = realpathSync(file); // A linked one is written where it is.
        text = readFileSync(file, 'utf8');
    } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        // Its target may be back later, with the user's settings.
        if (isLink(file)) throw new Error(`${file} leads to ${printable(readlinkSync(file))}, which isn't there`);
        return { file, raw: {} };
    }
    let raw;
    try {
        raw = JSON.parse(text);
    } catch {
        throw new Error(`${file} is not valid JSON`); // The parser's message quotes the file.
    }
    const groups = raw?.hooks ?? {};
    if (!isObject(raw) || !isObject(groups) || !HOOKS.every(({ event }) => Array.isArray(groups[event] ?? []))) {
        throw new Error(`the hooks in ${file} aren't in the form Claude Code takes`);
    }
    return { file, raw, text, indent: /^[ \t]+(?=")/m.exec(text)?.[0] };
}

/**
 * Write the settings in place. Running sandboxes have the file mounted
 * read-only in a directory their agents can write, and one renamed over it
 * would undo that mount. As a write can be cut short, the old text is kept
 * first, where agents can't write.
 */
function writeSettings({ file, text, indent = 2 }, settings) {
    const json = `${JSON.stringify(settings, null, indent)}\n`;
    if (text === undefined) return writeFileSync(file, json, { flag: 'wx', mode: 0o600 });
    const backup = join(stateDir(), 'claude-settings.json.bak');
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(backup, text, { mode: 0o600 });
    try {
        writeFileSync(file, json);
    } catch (e) {
        throw new Error(`${e.message}. What was in it is in ${backup}`);
    }
}

/** Create the flag file, but not through a dangling link, which an agent could have put there. */
function createFlag(flag) {
    try {
        writeFileSync(flag, '', { flag: 'wx' });
    } catch (e) {
        if (e.code !== 'EEXIST' || !existsSync(flag)) throw e;
    }
}

/** What to change in the file, for the user to read. */
function changeText(file, { missing, moved }) {
    const parts = moved.map((m) => `In ${file}, a ${m.event} hook of Kronik's leads nowhere. Its command\n  ${m.from}\nbecomes\n  ${m.to}`);
    if (Object.keys(missing).length) parts.push(`To add to ${file}:\n${JSON.stringify({ hooks: missing }, null, 2)}`);
    return parts.join('\n');
}

/**
 * Add the hooks that are missing, if Claude Code is installed. `ask` puts a
 * text and a yes or no question to the user, and is null when there is no
 * terminal to do it in. Returns { lines, problems, ok }, with `ok` when they
 * are there and on now, with no problem.
 */
export async function installHooks(ask) {
    if (!harnessInstalled('claude')) return { lines: [], problems: [], ok: false };
    const flag = flagFile();
    const turnOn = `touch ${shq(flag)}`;
    const byHand = existsSync(flag) ? 'make that change yourself' : `make that change yourself, and turn the hooks on with: ${turnOn}`;
    const purpose = "Two Claude Code hooks tell each agent in a workspace of Kronik's how to coordinate, and remind it to title its tab.";

    let current;
    try {
        current = readSettings();
    } catch (e) {
        const { missing } = complete({});
        return {
            lines: [`${purpose} ${changeText(join(configDirOf('claude'), 'settings.json'), { missing, moved: [] })}`],
            problems: [`${e.message}, so it was left as it is. Fix it and run this again, or ${byHand}`],
            ok: false,
        };
    }
    const problems = current.raw.disableAllHooks === true ? [`${current.file} has "disableAllHooks", so Kronik's hooks don't run`] : [];
    const change = complete(current.raw);
    problems.push(...change.dead.map((d) => `a ${d.event} hook in ${current.file} leads nowhere, and was left because another entry names the same script. Fix its path or remove it: ${printable(d.command)}`));
    // They may well work: the user wrote them.
    const unsure = change.unsure.map((u) => `Can't tell whether the ${u.event} hook in ${current.file} finds ${u.script}, so check its path yourself.`);
    if (!change.moved.length && !Object.keys(change.missing).length) {
        // Its absence may be the user's choice.
        const on = existsSync(flag);
        const lines = on ? [] : [`Kronik's Claude Code hooks are in place but off. To turn them on: ${turnOn}`];
        return { lines: [...lines, ...unsure], problems, ok: on && !unsure.length && !problems.length };
    }

    const text = `${purpose}\n${changeText(current.file, change)}`;
    if (!ask) return { lines: [`${text}\nThere is no terminal to ask you in, so ${byHand}`, ...unsure], problems, ok: false };
    if (!(await ask(text, 'Change the file and turn the hooks on?'))) {
        return { lines: [`Left ${current.file} as it is. To have the hooks later, run this again, or ${byHand}`, ...unsure], problems, ok: false };
    }
    try {
        // Claude Code may have written it while the question was open.
        current = readSettings();
        writeSettings(current, complete(current.raw).settings);
    } catch (e) {
        return { lines: unsure, problems: [...problems, `couldn't put the hooks in place: ${e.message}. Run this again, or ${byHand}`], ok: false };
    }
    try {
        createFlag(flag);
    } catch (e) {
        return { lines: [`Kronik's hooks are in ${current.file}, but off.`, ...unsure], problems: [...problems, `couldn't turn the hooks on: ${e.message}. They run once ${flag} is there, as a file`], ok: false };
    }
    return { lines: [`Kronik's hooks are in ${current.file} and on, for new sessions. To turn them off, delete ${flag}.`, ...unsure], problems, ok: !unsure.length && !problems.length };
}
