// The check `kronik setup` makes in a new tab, with a stand-in Herdr that runs
// what is typed into a pane with the PATH its new tabs get.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkNewTab, tabProblems as problemsIn, type Found } from '../dist/new-tab.js';

const root = mkdtempSync(join(tmpdir(), 'kronik-new-tab-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const kronik = new URL('../bin/kronik.js', import.meta.url).pathname;

const script = (file: string, body: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
};

/** Run `kronik setup Webshop` where new tabs have the commands in `tab`, and this shell has them all. `claude` is Claude Code's settings, if it's there, with the hooks on. */
function setup(tab: Record<string, string>, { herdr = '', env = {}, claude }: { herdr?: string; env?: NodeJS.ProcessEnv; claude?: object } = {}) {
    const home = mkdtempSync(join(root, 'home-'));
    const [here, there] = [join(home, 'here'), join(home, '.local/bin')];
    mkdirSync(there, { recursive: true });
    for (const name of ['kronik', 'converse']) script(join(here, name), 'echo 1.0.0');
    // Converse's own package, with its skill.
    mkdirSync(join(here, 'skill'));
    writeFileSync(join(here, 'skill/SKILL.md'), '');
    writeFileSync(join(here, 'package.json'), '{"name":"@converse/cli"}');
    // All that the stand-in Herdr needs, since the system's directories may have a harness in them.
    symlinkSync('/usr/bin/env', join(here, 'env'));
    for (const [name, body] of Object.entries(tab)) script(join(there, name), body);
    mkdirSync(join(home, '.config/kronik'), { recursive: true });
    writeFileSync(join(home, '.config/kronik/config.json'), JSON.stringify({ workspaces: { Webshop: { room: 'webshop@conference.example.org' } } }));
    if (claude) {
        mkdirSync(join(home, '.claude'));
        writeFileSync(join(home, '.claude/settings.json'), JSON.stringify(claude));
        writeFileSync(join(home, '.claude/.coordination-always'), '');
    }
    script(
        join(here, 'herdr'),
        `echo "$1 $2 $3" >> "${home}/calls"
        ${herdr}
        case "$1 $2" in
        "workspace list") echo '{"result":{"workspaces":[{"workspace_id":"w1","label":"Shop"}]}}';;
        "tab create") echo '{"result":{"tab":{"tab_id":"w1:t9","workspace_id":"w1","label":"Kronik"},"root_pane":{"pane_id":"w1:p9","tab_id":"w1:t9","workspace_id":"w1"}}}';;
        "pane run") env PATH="${there}" /bin/sh -c "$4" >/dev/null 2>&1 & ;;
        esac`,
    );
    const r = spawnSync(process.execPath, [kronik, 'setup', 'Webshop'], {
        encoding: 'utf8',
        cwd: home, // Not a repo, which setup would add to the workspace.
        env: { PATH: here, HOME: home, HERDR_BIN_PATH: join(here, 'herdr'), KRONIK_STATE_DIR: join(home, 'state'), ...env },
    });
    assert.equal(r.status, 0, r.stderr);
    const calls = existsSync(join(home, 'calls')) ? readFileSync(join(home, 'calls'), 'utf8') : '';
    return { stdout: r.stdout, stderr: r.stderr, calls };
}

const NODE = `echo ${process.version}`;
const OK = 'echo 1.0.0';

test('setup says nothing when a new Herdr tab finds both commands, and closes the tab', () => {
    const { stderr, calls } = setup({ node: NODE, kronik: OK, converse: OK });
    assert.equal(stderr, '');
    assert.match(calls, /tab create[^]*pane run w1:p9[^]*tab close w1:t9/);
});

const agentHook = (name: string) => [{ hooks: [{ type: 'command', command: `node ${new URL(`../agent-hooks/${name}.mjs`, import.meta.url).pathname}` }] }];
const HOOKED = { hooks: { SessionStart: agentHook('session-start'), PostToolUse: agentHook('tab-reminder') } };
const TAB = { node: NODE, kronik: OK, converse: OK };

test('setup ends by saying that all is in order', () => {
    const { stdout, stderr } = setup(TAB, { claude: HOOKED });
    assert.equal(stderr, '');
    assert.match(stdout, /\nSkills, hooks and new tabs: all in order\.\n$/);
});

test('the last line leaves out a part with a problem, and one that was not checked', () => {
    const last = (...args: Parameters<typeof setup>) =>
        setup(...args)
            .stdout.trimEnd()
            .split('\n')
            .at(-1);
    assert.equal(last({ node: NODE }, { claude: HOOKED }), 'Skills and hooks: all in order.');
    assert.equal(last({}, { claude: HOOKED, herdr: 'exit 1' }), 'Skills and hooks: all in order.');
    assert.equal(last(TAB, { claude: { ...HOOKED, disableAllHooks: true } }), 'Skills and new tabs: all in order.');
    // There is no terminal to agree to the hooks in.
    assert.equal(last(TAB, { claude: {} }), 'Skills and new tabs: all in order.');
    // No harness at all.
    assert.equal(last(TAB), 'New tabs: in order.');
    assert.doesNotMatch(setup({ node: NODE }).stdout, /in order/);
});

test("setup reports a command that only this shell's PATH has, with the fix", () => {
    const { stderr, calls } = setup({ node: NODE, converse: OK });
    assert.match(stderr, /doesn't find kronik, .*npm install -g --prefix ~\/\.local kronik$/m);
    assert.match(calls, /tab close w1:t9/);
    assert.match(setup({ node: NODE }).stderr, /doesn't find kronik or converse, .* kronik @converse\/cli$/m);
});

test('without Herdr, setup reports no problem and says how to check by hand', () => {
    const { stdout, stderr } = setup({}, { herdr: 'echo "no server" >&2; exit 1' });
    assert.equal(stderr, '');
    assert.match(stdout, /in a new terminal: node --version && kronik --version && converse --version\. Node must be 22\.15 or later\.$/m);
    assert.doesNotMatch(stdout, /Herdr/);
});

test('in a Herdr pane, a Herdr that fails is a problem, with its cause', () => {
    const { stderr } = setup({}, { herdr: 'echo "wrong protocol" >&2; exit 1', env: { HERDR_ENV: '1' } });
    assert.match(stderr, /couldn't check a new Herdr tab: .*wrong protocol/);
});

test('a tab that Herdr fails to open is reported, with how to check by hand', () => {
    const { stdout, stderr } = setup({}, { herdr: '[ "$1 $2" = "tab create" ] && { echo "no room" >&2; exit 1; }' });
    assert.match(stderr, /couldn't check a new Herdr tab: .*no room/);
    assert.match(stdout, /in a new Herdr tab: node/);
});

const tabProblems = (what: Found, home?: string) => problemsIn(what, 'Herdr tab', home);
const found = (more: Partial<Found> = {}): Found => ({
    path: '/usr/bin',
    node: { file: '/usr/bin/node', version: 'v24.1.0' },
    commands: { kronik: { file: '/usr/bin/kronik', version: '1' }, converse: { file: '/usr/bin/converse', version: '1' } },
    ...more,
});

test('without ~/.local/bin on its PATH, the fix is to install under the Node of the new tab', () => {
    const [problem, ...more] = tabProblems(found({ commands: { kronik: { file: null }, converse: { file: '/usr/bin/converse' } } }), '/home/me');
    assert.match(problem, /Run this in a new Herdr tab, .*: npm install -g kronik$/);
    assert.deepEqual(more, []);
});

test('a Node that is too old or missing is reported, and what fails to run with a good one', () => {
    const node = (version: string) => tabProblems(found({ node: { file: '/usr/bin/node', version } }));
    for (const good of ['v22.15.0', 'v22.16.1', 'v26.0.0']) assert.deepEqual(node(good), []);
    for (const old of ['v18.20.0', 'v22.14.9']) assert.match(node(old).join(), new RegExp(`has Node ${old.slice(1)}, and Kronik needs 22\\.15 or later`));
    assert.match(tabProblems(found({ node: { file: null } })).join(), /finds no Node/);
    const broken = found();
    broken.commands.converse = { file: '/usr/bin/converse', error: 'Error: no module' };
    assert.deepEqual(tabProblems(broken), ["a new Herdr tab finds /usr/bin/converse, but it doesn't run there: Error: no module"]);
});

test('a link left behind by a removed Node version counts as missing', () => {
    const dir = mkdtempSync(join(root, 'link-'));
    symlinkSync(join(dir, 'gone'), join(dir, 'kronik'));
    const probe = new URL('../dist/tab-probe.js', import.meta.url).pathname;
    const out = join(dir, 'out');
    spawnSync(process.execPath, [probe, out, 'kronik'], { env: { PATH: dir } });
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')).commands, { kronik: { file: null } });
});

test('the Node to change comes before what to install with it', () => {
    const commands = { kronik: { file: null }, converse: { file: null } };
    for (const node of [{ file: null }, { file: '/usr/bin/node', version: 'v20.11.1' }]) {
        const [first, second, ...more] = tabProblems(found({ node, commands }));
        assert.match(first, /Make such a version your default/);
        assert.match(second, /npm install -g kronik @converse\/cli$/);
        assert.deepEqual(more, []);
    }
});

test("a Node that doesn't run is named, with its error", () => {
    assert.match(tabProblems(found({ node: { file: '/opt/node', error: 'bad ELF' } })).join(), /finds \/opt\/node, which doesn't run there \(bad ELF\)/);
});

/** A Herdr whose new tab never answers, and what it was asked. */
function silentHerdr(more = '') {
    const dir = mkdtempSync(join(root, 'silent-'));
    const calls = join(dir, 'calls');
    script(
        join(dir, 'herdr'),
        `echo "$1 $2 $3" >> "${calls}"
        ${more}
        case "$1 $2" in
        "workspace list") echo '{"result":{"workspaces":[{"workspace_id":"w1","label":"Shop"}]}}';;
        "tab create") echo '{"result":{"tab":{"tab_id":"w1:t9","workspace_id":"w1","label":"Kronik"},"root_pane":{"pane_id":"w1:p9","tab_id":"w1:t9","workspace_id":"w1"}}}';;
        esac`,
    );
    const env: NodeJS.ProcessEnv = { ...process.env, HERDR_BIN_PATH: join(dir, 'herdr'), TMPDIR: dir };
    delete env.HERDR_ENV;
    return { dir, env, calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '') };
}
/** The check in a process of its own, to send signals to. */
function checkIn(env: NodeJS.ProcessEnv) {
    const module = new URL('../dist/new-tab.js', import.meta.url).href;
    const child = spawn(process.execPath, ['--input-type=module', '-e', `await (await import(${JSON.stringify(module)})).checkNewTab()`], {
        env,
        stdio: 'ignore',
    });
    return { child, exited: new Promise((r) => child.on('exit', r)) };
}
const leftovers = (dir: string) => readdirSync(dir).filter((f) => f.startsWith('kronik-tab-'));

test('a tab whose shell never answers is closed, and reported with how to check by hand', async (t) => {
    const { dir, env, calls } = silentHerdr();
    const before = { ...process.env };
    t.after(() => (process.env = before));
    process.env = env;
    const { problems, hint } = await checkNewTab({ timeout: 300 });
    assert.match(problems.join(), /couldn't check a new Herdr tab: its shell gave no answer in 0\.3s/);
    assert.match(hint!, /in a new Herdr tab: node/);
    assert.match(calls(), /tab close w1:t9/);
    assert.deepEqual(leftovers(dir), []);
});

test('Ctrl-C during the wait closes the tab and leaves no files', async () => {
    const { dir, env, calls } = silentHerdr();
    const { child, exited } = checkIn(env);
    for (let i = 0; i < 100 && !calls().includes('pane run'); i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 200));
    child.kill('SIGINT');
    assert.equal(await exited, 130);
    assert.match(calls(), /tab close w1:t9/);
    assert.deepEqual(leftovers(dir), []);
});

test('Ctrl-C while Herdr opens the tab ends setup too', async () => {
    // As in a terminal, it ends the herdr command as well.
    const { dir, env } = silentHerdr('[ "$1 $2" = "tab create" ] && { kill -INT $PPID; exit 130; }');
    assert.equal(await checkIn(env).exited, 130);
    assert.deepEqual(leftovers(dir), []);
});
