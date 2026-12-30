// What `kronik setup` does for the user's harnesses: Kronik's skills, and its
// hooks in Claude Code's settings. Always in a temporary home.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    readlinkSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ask } from '../dist/ask.js';
import { installSkills } from '../dist/skills.js';
import { installHooks } from '../dist/claude-hooks.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'kronik-harness-')));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const kronik = fileURLToPath(new URL('../bin/kronik.js', import.meta.url));
const SKILLS = fileURLToPath(new URL('../skills', import.meta.url));
const HOOKS = fileURLToPath(new URL('../agent-hooks', import.meta.url));
// Node as on Linux, whatever this system is: elsewhere setup adds no sandbox block.
const onLinux = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'linux' })")}` };
const NONE = { lines: [], problems: [], ok: true };
const yes = async () => true;
const no = async () => false;

/** Make a new home, with these harness dirs, this process's own. */
function newHome(...dirs: string[]) {
    const home = mkdtempSync(join(root, 'home-'));
    for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'KRONIK_STATE_DIR', 'KRONIK_CONVERSE_BIN'])
        delete process.env[name];
    Object.assign(process.env, { HOME: home, PATH: join(home, 'bin') });
    for (const d of dirs) mkdirSync(join(home, d), { recursive: true });
    return {
        home,
        at: (...p: string[]) => join(home, ...p),
        settings: join(home, '.claude/settings.json'),
        flag: join(home, '.claude/.coordination-always'),
        read: () => JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8')),
        /** Every file and link, to see that nothing changed. */
        tree: () =>
            readdirSync(home, { recursive: true, withFileTypes: true }).map((e) => {
                const p = join(e.parentPath, e.name);
                return [p, e.isSymbolicLink() ? readlinkSync(p) : e.isFile() ? readFileSync(p, 'utf8') : '', lstatSync(p).mtimeMs];
            }),
    };
}

const write = (file: string, text: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
};
const hookOf = (path: string, more = {}) => ({ hooks: [{ type: 'command', command: `f=${path}; [ ! -f $f ] || node $f` }], ...more });

test('both skills are linked for each harness, and a second run changes nothing', () => {
    const h = newHome('.claude', '.codex', '.config');
    write(h.at('bin/opencode'), '#!/bin/sh\n');
    chmodSync(h.at('bin/opencode'), 0o755);
    const { lines, problems } = installSkills();
    assert.deepEqual(problems, []);
    assert.match(lines.join('\n'), /Claude Code\.[^]*Codex\./);
    for (const dir of ['.claude/skills', '.codex/skills']) {
        for (const name of ['coordination', 'handoff']) assert.equal(readlinkSync(h.at(dir, name)), join(SKILLS, name));
    }
    // It reads Claude's, so a second link would give it each skill twice.
    assert.ok(!existsSync(h.at('.config/opencode')));
    const before = h.tree();
    assert.deepEqual(installSkills(), NONE);
    assert.deepEqual(h.tree(), before);
});

test('OpenCode alone gets links of its own, and no harness gets a word', () => {
    const h = newHome('.config/opencode');
    installSkills();
    assert.ok(existsSync(h.at('.config/opencode/skills/handoff/SKILL.md')));
    assert.ok(!existsSync(h.at('.claude')));
    newHome();
    assert.match(installSkills().lines[0], /Found no Claude Code, Codex, OpenCode/);
});

test("the harnesses' own variables say where they are", async () => {
    const h = newHome('c', 'x', 'g/opencode');
    Object.assign(process.env, { CLAUDE_CONFIG_DIR: h.at('c'), CODEX_HOME: h.at('x'), XDG_CONFIG_HOME: h.at('g') });
    installSkills();
    await installHooks(yes);
    for (const d of ['c', 'x', 'g/opencode']) assert.ok(existsSync(h.at(d, 'skills/coordination/SKILL.md')), d);
    assert.ok(existsSync(h.at('c/settings.json')) && existsSync(h.at('c/.coordination-always')));
    assert.ok(!existsSync(h.at('.claude')));
});

test("a skills dir that links to another harness's is linked into once", () => {
    const h = newHome('.claude/skills', '.codex');
    symlinkSync('../.claude/skills', h.at('.codex/skills'));
    const { lines, problems } = installSkills();
    assert.equal(lines.length, 1);
    assert.deepEqual(problems, []);
    assert.ok(lstatSync(h.at('.codex/skills')).isSymbolicLink());
    assert.deepEqual(readdirSync(h.at('.claude/skills')).sort(), ['coordination', 'handoff']);
});

test("a skill by the same name that isn't Kronik's stays, and is reported once", () => {
    const h = newHome('.claude', '.config/opencode');
    write(h.at('.claude/skills/handoff/SKILL.md'), 'mine');
    mkdirSync(h.at('mine'));
    symlinkSync(h.at('mine'), h.at('.claude/skills/coordination'));
    const before = h.tree();
    const { lines, problems } = installSkills();
    assert.deepEqual(lines, []);
    assert.equal(problems.length, 2);
    assert.match(problems[0], /coordination leads to .*\/mine, so it was left/);
    assert.match(problems[1], /handoff is there already/);
    assert.deepEqual(h.tree(), before);
});

test("a dangling link of Kronik's is repaired, and any other left", () => {
    const h = newHome('.claude/skills');
    symlinkSync('/gone/node/v20/lib/node_modules/kronik/skills/handoff', h.at('.claude/skills/handoff'));
    symlinkSync('/gone/skills/coordination', h.at('.claude/skills/coordination'));
    const { problems } = installSkills();
    assert.equal(readlinkSync(h.at('.claude/skills/handoff')), join(SKILLS, 'handoff'));
    assert.equal(readlinkSync(h.at('.claude/skills/coordination')), '/gone/skills/coordination');
    assert.match(problems.join('\n'), /which isn't there/);
});

/** Install converse as npm does, under a Node version of this home's, and return its skill's directory. */
function addConverse(h: ReturnType<typeof newHome>, { skill = true, node = 'v26' } = {}) {
    const pkg = h.at('node', node, 'lib/node_modules/@converse/cli');
    write(join(pkg, 'package.json'), JSON.stringify({ name: '@converse/cli' }));
    write(join(pkg, 'bin/converse.js'), '#!/usr/bin/env node\n');
    chmodSync(join(pkg, 'bin/converse.js'), 0o755);
    if (skill) write(join(pkg, 'skill/SKILL.md'), '---\nname: converse-cli\n---\n');
    mkdirSync(h.at('bin'), { recursive: true });
    rmSync(h.at('bin/converse'), { force: true });
    symlinkSync(join(pkg, 'bin/converse.js'), h.at('bin/converse'));
    return join(pkg, 'skill');
}

test("converse's own skill is linked for each harness, by its name, and a second run changes nothing", () => {
    const h = newHome('.claude', '.codex');
    const skill = addConverse(h);
    const { lines, problems, ok } = installSkills();
    assert.deepEqual([problems, ok], [[], true]);
    assert.match(lines[0], /^Linked the coordination, handoff and converse-cli skills into .* for Claude Code\.$/);
    for (const dir of ['.claude/skills', '.codex/skills']) assert.equal(readlinkSync(h.at(dir, 'converse-cli')), skill);
    const before = h.tree();
    assert.deepEqual(installSkills(), NONE);
    assert.deepEqual(h.tree(), before);
});

test('a converse-cli skill that is there already will do, whether or not converse has one', () => {
    for (const skill of [true, false]) {
        const h = newHome('.claude/skills', 'src/converse.js/src/cli/skill');
        addConverse(h, { skill });
        write(h.at('src/converse.js/src/cli/skill/SKILL.md'), '');
        symlinkSync(h.at('src/converse.js/src/cli/skill'), h.at('.claude/skills/converse-cli'));
        installSkills();
        assert.deepEqual(installSkills(), NONE);
        assert.equal(readlinkSync(h.at('.claude/skills/converse-cli')), h.at('src/converse.js/src/cli/skill'));
    }
});

test('a converse-cli directory without a skill in it is reported', () => {
    const h = newHome('.claude/skills/converse-cli');
    addConverse(h);
    const { problems, ok } = installSkills();
    assert.match(problems[0], /converse-cli is there already/);
    assert.equal(ok, false);
    // Removing it helps only if converse has one to link.
    const none = newHome('.claude/skills/converse-cli');
    addConverse(none, { skill: false });
    const r = installSkills();
    assert.deepEqual(r.problems, []);
    assert.match(r.lines.at(-1)!, /^Found no converse-cli skill/);
});

test("a dangling link to converse's skill is repaired, and any other left", () => {
    for (const gone of ['/gone/node/v20/lib/node_modules/@converse/cli/skill', '/gone/converse.js/src/cli/skill']) {
        const h = newHome('.claude/skills');
        const skill = addConverse(h);
        symlinkSync(gone, h.at('.claude/skills/converse-cli'));
        assert.deepEqual(installSkills().problems, []);
        assert.equal(readlinkSync(h.at('.claude/skills/converse-cli')), skill);
    }
    const h = newHome('.claude/skills');
    addConverse(h);
    symlinkSync('/gone/mine', h.at('.claude/skills/converse-cli'));
    const { problems, ok } = installSkills();
    assert.match(problems[0], /which isn't there, so it was left as it is\. To use converse's skill/);
    assert.equal(ok, false);
    assert.equal(readlinkSync(h.at('.claude/skills/converse-cli')), '/gone/mine');
});

test('a converse without a skill to be found is mentioned, and is no problem', () => {
    const none = newHome('.claude', '.codex');
    addConverse(none, { skill: false });
    const wrapper = newHome('.claude');
    write(wrapper.at('bin/converse'), '#!/bin/sh\n');
    chmodSync(wrapper.at('bin/converse'), 0o755);
    // Another package's skill isn't converse's.
    write(wrapper.at('package.json'), '{"name":"mine"}');
    write(wrapper.at('skill/SKILL.md'), '');
    for (const h of [none, wrapper]) {
        Object.assign(process.env, { HOME: h.home, PATH: h.at('bin') });
        installSkills();
        const { lines, problems, ok } = installSkills();
        assert.deepEqual([lines.length, problems, ok], [1, [], false]);
        assert.match(lines[0], /^Found no converse-cli skill to link: .*\/bin\/converse isn't in/);
        assert.ok(!lstatSync(h.at('.claude/skills/converse-cli'), { throwIfNoEntry: false }));
    }
});

test('agreeing adds the hooks beside what is there and turns them on, once', async () => {
    const h = newHome('.claude');
    const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'mine.sh' }] };
    write(h.settings, JSON.stringify({ model: 'opus', hooks: { PostToolUse: [other], Stop: [other] } }, null, 4));
    chmodSync(h.settings, 0o640);
    let shown = '';
    await installHooks(async (text) => Boolean((shown = text)));
    assert.match(shown, /session-start\.mjs[^]*tab-reminder\.mjs/);
    assert.ok(!shown.includes('mine.sh'));
    const { model, hooks } = h.read();
    assert.equal(model, 'opus');
    assert.deepEqual(hooks.Stop, [other]);
    assert.deepEqual(hooks.PostToolUse[0], other);
    assert.match(hooks.PostToolUse[1].hooks[0].command, /tab-reminder/);
    assert.equal(hooks.SessionStart[0].matcher, 'startup|resume|clear|compact');
    assert.match(readFileSync(h.settings, 'utf8'), /^ {4}"model"/m);
    assert.equal(statSync(h.settings).mode & 0o777, 0o640);
    assert.ok(existsSync(h.flag));
    const before = h.tree();
    assert.deepEqual(await installHooks(assert.fail), NONE);
    assert.deepEqual(h.tree(), before);
});

test('the command added runs the hook, and does nothing where the script is gone', async () => {
    const h = newHome('.claude');
    await installHooks(yes);
    const { command } = h.read().hooks.PostToolUse[0].hooks[0];
    const bin = h.at('bin');
    write(join(bin, 'kronik'), '#!/bin/sh\n[ "$1" = tab ] && echo old\nexit 0\n');
    chmodSync(join(bin, 'kronik'), 0o755);
    symlinkSync(process.execPath, join(bin, 'node'));
    const run = (c: string) =>
        spawnSync('/bin/sh', ['-c', c], {
            encoding: 'utf8',
            input: '{"tool_input":{"command":"converse send x hi"}}',
            env: { PATH: `${bin}:/usr/bin:/bin`, HOME: h.home, HERDR_ENV: '1' },
        });
    assert.match(run(command).stdout, /without renaming your Herdr tab/);
    const gone = run(command.replace('agent-hooks', 'gone'));
    assert.deepEqual([gone.status, gone.stdout, gone.stderr], [0, '', '']);
});

test('declining, or no terminal, leaves the settings untouched and says what to do', async () => {
    const h = newHome('.claude');
    write(h.settings, '{"model":"opus"}');
    const before = h.tree();
    assert.equal((await installHooks(no)).ok, false);
    assert.match((await installHooks(no)).lines.join('\n'), /Left .*settings\.json as it is.*touch .*\.coordination-always/);
    assert.match((await installHooks(null)).lines.join('\n'), /"SessionStart"[^]*session-start\.mjs[^]*no terminal[^]*touch/);
    assert.deepEqual(h.tree(), before);
});

test("Kronik's hooks under another path or matcher aren't added again", async () => {
    const h = newHome('.claude', 'other/agent-hooks');
    for (const s of ['session-start.mjs', 'tab-reminder.mjs']) write(h.at('other/agent-hooks', s), '');
    const hooks = {
        SessionStart: [hookOf('~/other/agent-hooks/session-start.mjs', { matcher: 'startup' })],
        PostToolUse: [{ hooks: [{ type: 'command', command: 'node', args: [h.at('other/agent-hooks/tab-reminder.mjs')] }] }],
    };
    write(h.settings, JSON.stringify({ hooks }));
    // The user may have turned them off, so that is only said.
    const { lines, ok } = await installHooks(assert.fail);
    assert.match(lines[0], /in place but off/);
    assert.equal(ok, false);
    assert.ok(!existsSync(h.flag));
    assert.deepEqual(h.read(), { hooks });
    // One of the two missing: only that one is added.
    write(h.settings, JSON.stringify({ hooks: { SessionStart: hooks.SessionStart } }));
    await installHooks(yes);
    assert.deepEqual(h.read().hooks.SessionStart, hooks.SessionStart);
    assert.equal(h.read().hooks.PostToolUse.length, 1);
});

test('only hooks whose scripts are surely there are said to be in order', async () => {
    const h = newHome('.claude', 'my dir');
    write(h.flag, '');
    symlinkSync(HOOKS, h.at('my dir/agent-hooks'));
    symlinkSync(HOOKS, h.at('agent-hooks'));
    const run = async (command: string | ((script: string) => object)) => {
        const group = (s: string) => [
            {
                hooks: [
                    typeof command === 'function'
                        ? { type: 'command', ...command(s) }
                        : { type: 'command', command: `${command.replace('SCRIPT', `agent-hooks/${s}`)}` },
                ],
            },
        ];
        write(h.settings, JSON.stringify({ hooks: { SessionStart: group('session-start.mjs'), PostToolUse: group('tab-reminder.mjs') } }));
        return installHooks(assert.fail);
    };
    for (const good of [
        'node ~/SCRIPT',
        'node "$HOME/SCRIPT"',
        `${process.execPath} $HOME/SCRIPT`,
        `node '${h.at('my dir')}/SCRIPT'`,
        `node '${h.home}/SCRIPT'`,
        `f='${h.at('my dir')}/SCRIPT'; [ ! -f "$f" ] || node "$f"`,
        `node "${h.at('my dir')}/SCRIPT"`,
        'f=~/SCRIPT; [ ! -f $f ] || node $f',
        (s: string) => ({ command: 'node', args: [h.at('agent-hooks', s)] }),
    ]) {
        assert.deepEqual(await run(good), NONE, String(good));
    }
    for (const bad of [
        'node /gone/SCRIPT',
        'node "~/SCRIPT"',
        'mine.sh; node ~/SCRIPT',
        `node ${h.at('my dir')}/SCRIPT`,
        `f='${h.at('my dir')}/SCRIPT'; [ ! -f $f ] || node $f`,
        '/gone/bin/node ~/SCRIPT',
        'cat ~/SCRIPT',
        (s: string) => ({ command: 'cat', args: [h.at('agent-hooks', s)] }),
        (s: string) => ({ command: 'node', args: [`/gone/agent-hooks/${s}`] }),
    ]) {
        const { lines, problems, ok } = await run(bad);
        assert.deepEqual([problems, ok], [[], false], String(bad));
        assert.match(lines.join('\n'), /Can't tell whether the SessionStart hook .* finds session-start\.mjs[^]*PostToolUse/);
    }
    Object.assign(process.env, { HOME: h.at('my dir'), CLAUDE_CONFIG_DIR: h.at('.claude') });
    assert.deepEqual(await run('node "$HOME/SCRIPT"'), NONE);
    assert.match((await run('node $HOME/SCRIPT')).lines[0], /Can't tell/);
});

test("a hook setup can't read is mentioned too when the other one is missing", async () => {
    for (const answer of [yes, no, null]) {
        const h = newHome('.claude');
        write(
            h.settings,
            JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'mine.sh; node ~/agent-hooks/session-start.mjs' }] }] } }),
        );
        const { lines, ok } = await installHooks(answer);
        assert.match(lines.at(-1)!, /Can't tell whether the SessionStart hook/);
        assert.equal(ok, false);
    }
});

test('a hook whose script is gone gets the new path, in its own entry', async () => {
    const h = newHome('.claude');
    write(h.settings, JSON.stringify({ hooks: { SessionStart: [hookOf('/gone/kronik/agent-hooks/session-start.mjs', { matcher: 'startup' })] } }));
    let shown = '';
    await installHooks(async (text) => Boolean((shown = text)));
    assert.match(shown, /leads nowhere[^]*\/gone\//);
    const [group, ...more] = h.read().hooks.SessionStart;
    assert.deepEqual(more, []);
    assert.equal(group.matcher, 'startup');
    assert.ok(group.hooks[0].command.includes(join(HOOKS, 'session-start.mjs')));
});

test("settings that don't parse, or hold hooks in no known form, are left alone", async () => {
    for (const text of ['{ "model": "opus", }', '{"hooks":[]}', '{"hooks":{"SessionStart":{}}}', '[]']) {
        const h = newHome('.claude');
        write(h.settings, text);
        const { lines, problems } = await installHooks(assert.fail);
        assert.match(problems[0], /left as it is/, text);
        assert.match(lines[0], /tab-reminder\.mjs/);
        assert.equal(readFileSync(h.settings, 'utf8'), text);
        assert.ok(!existsSync(h.flag));
    }
});

test('what was written while the question was open is kept, and a linked file stays a link', async () => {
    const h = newHome('.claude', 'dotfiles');
    write(h.at('dotfiles/settings.json'), '{}');
    symlinkSync(h.at('dotfiles/settings.json'), h.settings);
    await installHooks(async () => {
        writeFileSync(h.settings, '{"model":"opus"}');
        return true;
    });
    assert.equal(h.read().model, 'opus');
    assert.ok(h.read().hooks.SessionStart);
    assert.ok(lstatSync(h.settings).isSymbolicLink());
});

test('settings are written in place, so that running sandboxes keep their mount of them, with the old ones kept', async () => {
    const h = newHome('.claude');
    write(h.settings, '{"model":"opus"}');
    const { ino } = statSync(h.settings);
    await installHooks(yes);
    assert.equal(statSync(h.settings).ino, ino);
    assert.deepEqual(readdirSync(h.at('.claude')).sort(), ['.coordination-always', 'settings.json']);
    assert.equal(readFileSync(h.at('.local/state/kronik/claude-settings.json.bak'), 'utf8'), '{"model":"opus"}');
});

test('a link in the place of the flag is not followed, and only the flag is reported', async () => {
    const h = newHome('.claude');
    symlinkSync(h.at('planted'), h.flag);
    const { lines, problems } = await installHooks(yes);
    assert.ok(!existsSync(h.at('planted')));
    assert.ok(h.read().hooks.SessionStart);
    assert.match(lines[0], /but off/);
    assert.match(problems[0], /couldn't turn the hooks on/);
});

test('a settings.json that links to a missing file stays', async () => {
    const h = newHome('.claude');
    symlinkSync(h.at('dotfiles/\x1b[2J/settings.json'), h.settings);
    const { problems } = await installHooks(assert.fail);
    assert.match(problems[0], /leads to .*dotfiles\/\\u\{1b\}\[2J.*which isn't there, so it was left as it is/);
    assert.ok(lstatSync(h.settings).isSymbolicLink());
});

test('hooks that are gone are repaired, one for each matcher, so that none runs twice', async () => {
    const h = newHome('.claude');
    const gone = '/gone/agent-hooks/session-start.mjs';
    const quoted = `f='/it'\\''s gone/agent-hooks/session-start.mjs'; [ ! -f "$f" ] || node "$f"`;
    const groups = [
        hookOf(gone, { matcher: 'startup' }),
        { matcher: 'resume', hooks: [{ type: 'command', command: quoted }] },
        hookOf('~' + gone, { matcher: 'startup' }),
        hookOf('$HOME' + gone, { matcher: 'clear' }),
    ];
    write(h.settings, JSON.stringify({ hooks: { SessionStart: groups } }));
    await installHooks(yes);
    const after = h.read().hooks.SessionStart;
    for (const g of [after[0], after[1], after[3]]) assert.ok(g.hooks[0].command.includes(join(HOOKS, 'session-start.mjs')), g.matcher);
    assert.deepEqual(after[2], groups[2]);
    // The one left is only reported.
    const { lines, problems } = await installHooks(assert.fail);
    assert.deepEqual(lines, []);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /leads nowhere, and was left because another entry .*~\/gone\//);
});

test("a hook that works, or whose form isn't Kronik's, is left alone, and so is a dead one beside it", async () => {
    const guarded = (f: string) => `f=${f}; [ ! -f "$f" ] || node "$f"`;
    for (const own of [
        '/usr/bin/mine.sh; node /gone/agent-hooks/session-start.mjs',
        'node "$HOME"/k/agent-hooks/session-start.mjs',
        guarded('~/my\\ dir/agent-hooks/session-start.mjs'),
        guarded('~/x; mine.sh; f=~/gone/agent-hooks/session-start.mjs'),
        guarded('~/k/agent-hooks/session-start.mjs'),
    ]) {
        const h = newHome('.claude');
        for (const d of ['k', 'my dir']) write(h.at(d, 'agent-hooks/session-start.mjs'), '');
        const groups = [{ hooks: [{ type: 'command', command: own }] }, hookOf('/gone/agent-hooks/session-start.mjs')];
        write(h.settings, JSON.stringify({ hooks: { SessionStart: groups } }));
        const { problems } = await installHooks(yes);
        assert.deepEqual(h.read().hooks.SessionStart, groups, own);
        assert.equal(problems.length, 1);
    }
});

test('a flag that links to a file that is there counts', async () => {
    const h = newHome('.claude');
    write(h.at('dotfiles/flag'), '');
    symlinkSync(h.at('dotfiles/flag'), h.flag);
    const { lines, problems } = await installHooks(yes);
    assert.deepEqual(problems, []);
    assert.match(lines[0], /and on, for new sessions/);
});

test("a link into a removed worktree of Kronik's is repaired, and a target is printed without control characters", () => {
    const h = newHome('.claude/skills');
    symlinkSync('/gone/kronik/.claude/worktrees/gizmo/skills/handoff', h.at('.claude/skills/handoff'));
    symlinkSync('/gone/\x1b[2Jx', h.at('.claude/skills/coordination'));
    const { problems } = installSkills();
    assert.equal(readlinkSync(h.at('.claude/skills/handoff')), join(SKILLS, 'handoff'));
    assert.ok(problems[0].includes('/gone/\\u{1b}[2Jx'), problems[0]);
});

test('only a yes is a yes, and the end of the input is a no', async () => {
    for (const [typed, answer] of [
        ['y\n', true],
        [' YES \n', true],
        ['n\n', false],
        ['\n', false],
        ['yeah\n', false],
        ['', false],
    ]) {
        const [input, output] = [new PassThrough(), new PassThrough()];
        input.end(typed);
        assert.equal(await ask('The change', 'Do it?', { input, output }), answer, JSON.stringify(typed));
        output.end();
        assert.match(await text(output), /^The change\nDo it\? \[y\/N\] /);
    }
});

test('kronik setup links the skills, prints the hooks without a terminal, and lists no skill dir for its own', () => {
    const h = newHome('.claude');
    write(h.at('.config/kronik/config.json'), JSON.stringify({ workspaces: { Webshop: { room: 'webshop@conference.example.org' } } }));
    const setup = () =>
        spawnSync(process.execPath, [kronik, 'setup', 'Webshop'], {
            encoding: 'utf8',
            cwd: h.home,
            env: { PATH: '/usr/bin:/bin', HOME: h.home, HERDR_BIN_PATH: '/bin/false', KRONIK_STATE_DIR: h.at('state'), ...onLinux },
        });
    let r = setup();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Linked the coordination and handoff skills[^]*There is no terminal/);
    assert.ok(!existsSync(h.settings));
    r = setup();
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /Linked/);
    assert.deepEqual(JSON.parse(readFileSync(h.at('.config/kronik/config.json'), 'utf8')).workspaces.Webshop.sandbox, {});
});

test("kronik setup lists no skill dir for converse's skill, so that the user's own are still found later", () => {
    const h = newHome('.claude');
    const skill = addConverse(h);
    const config = h.at('.config/kronik/config.json');
    write(config, JSON.stringify({ workspaces: { Webshop: { room: 'webshop@conference.example.org' } } }));
    const setup = () => {
        const env = { PATH: `${h.at('bin')}:/usr/bin:/bin`, HOME: h.home, HERDR_BIN_PATH: '/bin/false', KRONIK_STATE_DIR: h.at('state'), ...onLinux };
        const r = spawnSync(process.execPath, [kronik, 'setup', 'Webshop'], { encoding: 'utf8', cwd: h.home, env });
        assert.equal(r.status, 0, r.stderr);
        return JSON.parse(readFileSync(config, 'utf8')).workspaces.Webshop.sandbox;
    };
    assert.deepEqual(setup(), {});
    assert.equal(readlinkSync(h.at('.claude/skills/converse-cli')), skill);
    const before = h.tree();
    assert.deepEqual(setup(), {});
    assert.deepEqual(h.tree(), before);
    write(h.at('src/skills/mine/SKILL.md'), '');
    symlinkSync(h.at('src/skills/mine'), h.at('.claude/skills/mine'));
    assert.deepEqual(setup(), { skill_dirs: [h.at('src/skills')] });
});

test('after a change of Node version, setup moves the link to the converse in use, and lists neither', () => {
    const h = newHome('.claude');
    const config = h.at('.config/kronik/config.json');
    write(config, JSON.stringify({ workspaces: { Webshop: { room: 'webshop@conference.example.org' } } }));
    for (const node of ['v24', 'v26']) {
        const skill = addConverse(h, { node });
        const env = { PATH: `${h.at('bin')}:/usr/bin:/bin`, HOME: h.home, HERDR_BIN_PATH: '/bin/false', KRONIK_STATE_DIR: h.at('state'), ...onLinux };
        const r = spawnSync(process.execPath, [kronik, 'setup', 'Webshop'], { encoding: 'utf8', cwd: h.home, env });
        assert.deepEqual([r.status, r.stderr], [0, '']);
        assert.equal(readlinkSync(h.at('.claude/skills/converse-cli')), skill);
        assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).workspaces.Webshop.sandbox, {});
    }
});

test("a link into converse's package is listed when converse is a wrapper, since setup leaves it", () => {
    const h = newHome('.claude/skills');
    const skill = addConverse(h);
    rmSync(h.at('bin/converse'));
    write(h.at('bin/converse'), '#!/bin/sh\n');
    chmodSync(h.at('bin/converse'), 0o755);
    symlinkSync(skill, h.at('.claude/skills/converse-cli'));
    const config = h.at('.config/kronik/config.json');
    write(config, JSON.stringify({ workspaces: { Webshop: { room: 'webshop@conference.example.org' } } }));
    const env = { PATH: `${h.at('bin')}:/usr/bin:/bin`, HOME: h.home, HERDR_BIN_PATH: '/bin/false', KRONIK_STATE_DIR: h.at('state'), ...onLinux };
    const r = spawnSync(process.execPath, [kronik, 'setup', 'Webshop'], { encoding: 'utf8', cwd: h.home, env });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readlinkSync(h.at('.claude/skills/converse-cli')), skill);
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).workspaces.Webshop.sandbox, { skill_dirs: [dirname(skill)] });
});

test("a skills dir that can't be read doesn't keep setup from the sandbox block", () => {
    const h = newHome('.claude');
    addConverse(h);
    write(h.at('.claude/skills'), '');
    const config = h.at('.config/kronik/config.json');
    write(config, JSON.stringify({ workspaces: { Webshop: { room: 'webshop@conference.example.org' } } }));
    const env = { PATH: `${h.at('bin')}:/usr/bin:/bin`, HOME: h.home, HERDR_BIN_PATH: '/bin/false', KRONIK_STATE_DIR: h.at('state'), ...onLinux };
    const r = spawnSync(process.execPath, [kronik, 'setup', 'Webshop'], { encoding: 'utf8', cwd: h.home, env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /couldn't link the converse-cli skill/);
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).workspaces.Webshop.sandbox, {});
});
