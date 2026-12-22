// Agents that share a tab, through the hooks Herdr runs and a Herdr whose tabs
// and panes the tests change.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'kronik-panes-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const state = join(root, 'state');
Object.assign(process.env, {
    KRONIK_STATE_DIR: state,
    KRONIK_CONFIG_DIR: join(root, 'config'),
    KRONIK_RUNTIME_DIR: join(root, 'run'),
    HERDR_BIN_PATH: join(root, 'herdr'),
    KRONIK_CONVERSE_BIN: join(root, 'converse'),
    HERDR_ENV: '1',
});
for (const name of ['KRONIK_SOCKET', 'CONVERSE_SOCKET', 'CONVERSE_ACCOUNT']) delete process.env[name];

const worldFile = join(root, 'world.json');
const calls = join(root, 'converse-calls');
const script = (path, body) => {
    writeFileSync(path, `#!/usr/bin/env node\n${body}`);
    chmodSync(path, 0o755);
};
// `moved` maps a pane's old id to its new one, by which Herdr finds it too.
script(
    process.env.HERDR_BIN_PATH,
    `const fs = require('fs'); const f = ${JSON.stringify(worldFile)};
    const w = JSON.parse(fs.readFileSync(f, 'utf8')); if (w.down) process.exit(1); let [noun, verb, id, arg] = process.argv.slice(2);
    if (noun === 'pane') id = w.moved[id] ?? id;
    let r = {};
    if (verb === 'list') {
        // Not seen by a handoff as it picks a tab, but right after.
        if (noun === 'pane' && w.late) {
            if (w.listed) { w.panes.push(w.late); delete w.late; }
            w.listed = true;
            fs.writeFileSync(f, JSON.stringify(w));
        }
        r = { [noun + 's']: w[noun + 's'] };
    }
    else if (verb === 'get') { r = { [noun]: w[noun + 's'].find((x) => x[noun + '_id'] === id) }; if (!r[noun]) process.exit(1); }
    else if (verb === 'rename') { w.tabs.find((t) => t.tab_id === id).label = arg; fs.writeFileSync(f, JSON.stringify(w)); }
    else if (verb === 'split') {
        const from = w.panes.find((p) => p.pane_id === arg);
        const made = { ...from, pane_id: 'w1:p' + (10 + w.panes.length), agent: null, agent_status: 'unknown' };
        w.panes.push(made); (w.splits ??= []).push(process.argv.slice(4)); fs.writeFileSync(f, JSON.stringify(w)); r = { pane: made };
    }
    else if (verb === 'run') {
        if (w.noRun) process.exit(1);
        (w.typed ??= []).push([id, arg]);
        if (!w.fails) { w.panes.find((p) => p.pane_id === id).agent = 'claude'; w.busy.push(id); }
        fs.writeFileSync(f, JSON.stringify(w));
    }
    else if (verb === 'read') r = 'gone';
    else if (noun === 'notification') { w.notified = (w.notified ?? 0) + 1; fs.writeFileSync(f, JSON.stringify(w)); }
    else if (verb === 'process-info') r = { process_info: { shell_pid: w.shell ?? 1, foreground_processes: [{ pid: w.busy.includes(arg) ? 2 : (w.shell ?? 1) }] } };
    console.log(JSON.stringify({ result: r }));`,
);
const accounts = ['bender', 'gizmo', 'marvin'].map((nick, i) => {
    const name = `test-tab-${i + 1}`;
    const config = join(root, `${name}.json`);
    writeFileSync(config, JSON.stringify({ nick, policy: { rooms: ['r@c.example.org'] } }));
    return { name, config, jid: `${name}@example.org` };
});
script(
    process.env.KRONIK_CONVERSE_BIN,
    `const a = process.argv.slice(2);
    if (a[0] === 'accounts') for (const x of ${JSON.stringify(accounts)}) console.log(JSON.stringify(x));
    else require('fs').appendFileSync(${JSON.stringify(calls)}, a.join(' ') + '\\n');`,
);

const { runHook } = await import('../src/hook.js');
const { findEmptyTab, handoff } = await import('../src/handoff.js');
const { refreshShared } = await import('../src/titles.js');
const { allAgents, agentForPane, isVacated, noteStarted } = await import('../src/agents.js');
const { renameOwnTab, ownTab } = await import('../src/status.js');
const { writeState, readRecords, recordFile } = await import('../src/config.js');

const pane = (pane_id, tab_id, agent = null) => ({ pane_id, tab_id, workspace_id: tab_id.split(':')[0], agent, agent_status: agent ? 'working' : 'unknown' });
const world = () => JSON.parse(readFileSync(worldFile, 'utf8'));
const change = (fn) => {
    const w = world();
    fn(w);
    writeFileSync(worldFile, JSON.stringify(w));
};
const label = (tab = 'w1:t1') => world().tabs.find((t) => t.tab_id === tab).label;
const hook = (event, data) => runHook(event, JSON.stringify({ data }));
const start = (id, tab = 'w1:t1') => {
    change((w) => {
        const own = w.panes.find((p) => p.pane_id === id);
        if (own) own.agent = 'claude';
        else w.panes.push(pane(id, tab, 'claude'));
    });
    hook('pane.agent_detected', { pane_id: id, agent: 'claude' });
};
const exit = (id) => {
    change((w) => (w.panes.find((p) => p.pane_id === id).agent = null));
    hook('pane.agent_detected', { pane_id: id, released: true });
};
const close = (id) => {
    change((w) => (w.panes = w.panes.filter((p) => p.pane_id !== id)));
    hook('pane.closed', { pane_id: id });
};
const rename = (id, text) => {
    process.env.HERDR_PANE_ID = id;
    return renameOwnTab(text);
};
const running = () => Object.fromEntries(allAgents().map((a) => [a.pane.pane_id, a.nick]));
const given = () => Object.fromEntries(readRecords('agents').map(([id, r]) => [id, r.account]));
const stopped = () => readFileSync(calls, 'utf8').split('\n').filter((l) => l.startsWith('daemon stop'));

beforeEach(() => {
    process.env.HERDR_PANE_ID = 'w1:p1';
    rmSync(state, { recursive: true, force: true });
    mkdirSync(state);
    mkdirSync(process.env.KRONIK_CONFIG_DIR, { recursive: true });
    writeFileSync(join(process.env.KRONIK_CONFIG_DIR, 'config.json'), JSON.stringify({ workspaces: { Test: {} } }));
    writeFileSync(join(state, 'relay.pid'), String(process.pid)); // So that no hook starts one.
    writeState('agents-seeded.json', { at: 1 });
    writeFileSync(calls, '');
    writeFileSync(
        worldFile,
        JSON.stringify({
            workspaces: [{ workspace_id: 'w1', label: 'Test' }, { workspace_id: 'w2', label: 'Other' }],
            tabs: ['w1:t1', 'w1:t2', 'w2:t1'].map((tab_id) => ({ tab_id, workspace_id: tab_id.split(':')[0], label: 'x' })),
            panes: [pane('w1:p1', 'w1:t1'), pane('w1:p2', 'w1:t2'), pane('w2:p1', 'w2:t1')],
            moved: {},
            busy: [],
        }),
    );
});

test('two agents in one tab have names and accounts of their own, and closing one frees only its own', () => {
    start('w1:p1');
    start('w1:p3');
    assert.deepEqual(running(), { 'w1:p1': 'bender', 'w1:p3': 'gizmo' });
    // Quit and started again in its pane, it is the same agent.
    exit('w1:p1');
    start('w1:p1');
    assert.deepEqual(running(), { 'w1:p1': 'bender', 'w1:p3': 'gizmo' });
    assert.deepEqual(stopped(), ['daemon stop --account test-tab-1']);
    close('w1:p3');
    assert.deepEqual(given(), { 'w1:p1': 'test-tab-1' });
    assert.deepEqual(stopped().slice(1), ['daemon stop --account test-tab-2']);
});

test('a tab that closed frees the accounts of all its panes, and no other', () => {
    start('w1:p1');
    start('w1:p3');
    start('w1:p2');
    change((w) => {
        w.tabs = w.tabs.filter((t) => t.tab_id !== 'w1:t1');
        w.panes = w.panes.filter((p) => p.tab_id !== 'w1:t1');
    });
    hook('tab.closed', { tab_id: 'w1:t1' });
    assert.deepEqual(given(), { 'w1:p2': 'test-tab-3' });
    assert.deepEqual(stopped().sort(), ['daemon stop --account test-tab-1', 'daemon stop --account test-tab-2']);
    // Herdr's last tab, after which it lists nothing.
    change((w) => Object.assign(w, { tabs: [], panes: [] }));
    hook('tab.closed', { tab_id: 'w1:t2' });
    assert.deepEqual(given(), {});
});

test('names survive a restart of Herdr, also one that lists no panes yet', () => {
    start('w1:p1');
    start('w1:p3');
    const before = given();
    const { panes } = world();
    change((w) => (w.panes = []));
    hook('startup');
    assert.deepEqual(given(), before);
    change((w) => (w.panes = panes.filter((p) => p.pane_id !== 'w1:p3')));
    hook('startup');
    assert.deepEqual(given(), { 'w1:p1': 'test-tab-1' }, 'less those of panes that are gone');
});

test("a shared tab is titled with its agents' names, then with the title of the one left", async () => {
    start('w1:p1');
    assert.equal(label(), 'x', 'an agent alone changes no title by starting');
    assert.equal(await rename('w1:p1', 'PROJ-175'), 'bender: PROJ-175');
    start('w1:p3');
    assert.equal(label(), 'bender + gizmo');
    assert.equal(await rename('w1:p3', 'PR 9'), 'bender + gizmo');
    exit('w1:p3');
    assert.equal(label(), 'bender: PROJ-175');
    start('w1:p3');
    close('w1:p1');
    assert.equal(label(), 'gizmo', 'not the task of the session before');
    await rename('w1:p3', 'PR 9');
    // The last one leaves its title behind.
    exit('w1:p3');
    assert.equal(label(), 'gizmo: PR 9');
});

test('one left that never gave a title gets its name', async () => {
    start('w1:p1');
    await rename('w1:p1', 'PROJ-175');
    start('w1:p3');
    exit('w1:p1');
    assert.equal(label(), 'gizmo');
});

test('a title the user chose stays, until an agent asks for another', async () => {
    start('w1:p1');
    start('w1:p3');
    assert.equal(label(), 'x');
    await rename('w1:p1', 'PROJ-175');
    assert.equal(label(), 'bender + gizmo');
    change((w) => (w.tabs[0].label = 'mine'));
    exit('w1:p3');
    assert.equal(label(), 'mine');
    start('w1:p3');
    assert.equal(label(), 'mine');
});

test('a title from before Kronik kept them is known by the name in it', () => {
    start('w1:p1');
    change((w) => (w.tabs[0].label = 'bender: PROJ-175'));
    start('w1:p3');
    assert.equal(label(), 'bender + gizmo');
    exit('w1:p3');
    assert.equal(label(), 'bender: PROJ-175');
});

test('a pane moved to another tab keeps its agent, and both tabs their right titles', async () => {
    start('w1:p1');
    start('w1:p3');
    await rename('w1:p1', 'A');
    await rename('w1:p3', 'B');
    change((w) => (w.panes.find((p) => p.pane_id === 'w1:p3').tab_id = 'w1:t2'));
    hook('pane.moved', { previous_pane_id: 'w1:p3', pane: world().panes.find((p) => p.pane_id === 'w1:p3') });
    assert.deepEqual(running(), { 'w1:p1': 'bender', 'w1:p3': 'gizmo' });
    assert.equal(label(), 'bender: A');
    // Its shell has the old HERDR_TAB_ID, which nothing reads.
    process.env.HERDR_TAB_ID = 'w1:t1';
    assert.equal(await rename('w1:p3', 'C'), 'gizmo: C');
    assert.equal(label('w1:t2'), 'gizmo: C');
    assert.equal((await ownTab()).tab, 'w1:t2');
});

test('a pane moved to another workspace becomes an agent of that one, and its old id still finds it', () => {
    writeFileSync(join(process.env.KRONIK_CONFIG_DIR, 'config.json'), JSON.stringify({ workspaces: { Test: {}, Other: { account_prefix: 'none' } } }));
    start('w1:p1');
    start('w1:p3');
    change((w) => {
        Object.assign(w.panes.find((p) => p.pane_id === 'w1:p3'), { pane_id: 'w2:p2', tab_id: 'w2:t1', workspace_id: 'w2' });
        w.moved['w1:p3'] = 'w2:p2';
    });
    hook('pane.moved', { previous_pane_id: 'w1:p3', pane: world().panes.find((p) => p.pane_id === 'w2:p2') });
    assert.deepEqual(given(), { 'w1:p1': 'test-tab-1' });
    assert.deepEqual(stopped(), ['daemon stop --account test-tab-2']);
    assert.equal(agentForPane('w1:p3'), null);
    // There, with the same accounts for the test's sake.
    writeFileSync(join(process.env.KRONIK_CONFIG_DIR, 'config.json'), JSON.stringify({ workspaces: { Test: {}, Other: { account_prefix: 'test' } } }));
    assert.equal(agentForPane('w1:p3', { assign: true }).pane.pane_id, 'w2:p2');
    assert.ok(given()['w2:p2']);
});

test('a handoff takes a pane again only if its tab has been left by every agent', () => {
    const vacated = () => isVacated('w1:p1', world().tabs[0]);
    start('w1:p1');
    noteStarted('w1:p1');
    start('w1:p3');
    exit('w1:p1');
    exit('w1:p3');
    assert.equal(vacated(), false, "another agent, the user's, was still there");
    start('w1:p1');
    noteStarted('w1:p1');
    exit('w1:p1');
    assert.equal(vacated(), true);
    close('w1:p1');
    assert.deepEqual(readRecords('vacated'), []);
});

test('the records by tab are converted once, and the running agents keep their names', () => {
    rmSync(join(state, 'agents-seeded.json'));
    writeState('tabs-seeded.json', { at: 1 });
    writeState(recordFile('tabs', 'w1:t1'), { account: 'test-tab-3', at: 5 });
    writeState(recordFile('tabs', 'w1:t2'), { account: 'test-tab-2', at: 6, exited: true });
    writeState(recordFile('tabs', 'w1:t9'), { account: 'test-tab-1', at: 7 });
    writeState(recordFile('vacated', 'w1:t2'), { label: 'x' });
    writeState(recordFile('panes', 'w1:p3'), { account: 'test-tab-3', tab: 'w1:t1' });
    // Two agents shared tab 1 and its account; the messages went to pane 3's.
    change((w) => {
        w.panes[0].agent = 'claude';
        w.panes.push(pane('w1:p3', 'w1:t1', 'claude'));
    });
    writeState(recordFile('runs', 'test-tab-3'), { since: 5, pane: 'w1:p3', tab: 'w1:t1' });
    hook('pane.agent_detected', { pane_id: 'w1:p1', agent: 'claude' });
    assert.deepEqual(running(), { 'w1:p3': 'marvin', 'w1:p1': 'bender' });
    assert.equal(given()['w1:p2'], 'test-tab-2');
    assert.ok(isVacated('w1:p2', world().tabs[1]));
    assert.deepEqual([...readRecords('panes'), ...readRecords('tabs')], []);
    // Only once.
    close('w1:p3');
    hook('startup');
    assert.deepEqual(Object.keys(given()).sort(), ['w1:p1', 'w1:p2']);
});

test('an agent that exits is logged out each time, also one started again by hand', () => {
    for (let i = 1; i <= 2; i++) {
        start('w1:p1');
        exit('w1:p1');
        assert.equal(stopped().length, i);
    }
});

test('an agent that moved to another workspace keeps its account from others while its process runs', async () => {
    start('w1:p1');
    await rename('w1:p1', 'A');
    noteStarted('w1:p1');
    const child = spawn('sleep', ['60'], { stdio: 'ignore' });
    try {
        writeState(recordFile('agents', 'w1:p1'), { account: 'test-tab-1', at: 1, pid: child.pid });
        change((w) => {
            Object.assign(w.panes.find((p) => p.pane_id === 'w1:p1'), { pane_id: 'w2:p2', tab_id: 'w2:t1', workspace_id: 'w2' });
            w.moved['w1:p1'] = 'w2:p2';
        });
        close('w1:p9'); // Before Herdr's word of the move is handled.
        assert.deepEqual(stopped(), []);
        hook('pane.moved', { previous_pane_id: 'w1:p1', pane: world().panes.find((p) => p.pane_id === 'w2:p2') });
        assert.deepEqual(stopped(), []);
        assert.equal(world().notified, 1, 'the user is told to restart it');
        start('w1:p2', 'w1:t2');
        exit('w1:p2');
        assert.deepEqual(stopped(), ['daemon stop --account test-tab-2']);
        start('w1:p2', 'w1:t2');
        hook('startup');
        assert.deepEqual(given(), { 'w1:p1': 'test-tab-1', 'w1:p2': 'test-tab-2' });
    } finally {
        const gone = new Promise((r) => child.once('exit', r));
        child.kill();
        await gone;
    }
    exit('w2:p2');
    assert.deepEqual(given(), { 'w1:p2': 'test-tab-2' });
    assert.deepEqual(stopped().slice(1), ['daemon stop --account test-tab-1']);
});

test('a pane that closes is handled though Herdr cannot list the others', () => {
    start('w1:p1');
    change((w) => (w.down = true));
    hook('pane.closed', { pane_id: 'w1:p1' });
    assert.deepEqual(given(), {});
    assert.deepEqual(readRecords('runs'), []);
    assert.equal(stopped().length, 1);
});

test('a moved agent Kronik never named gets no notice', () => {
    change((w) => {
        Object.assign(w.panes[0], { pane_id: 'w2:p2', tab_id: 'w2:t1', workspace_id: 'w2', agent: 'claude' });
        w.moved['w1:p1'] = 'w2:p2';
    });
    hook('pane.moved', { previous_pane_id: 'w1:p1', pane: world().panes[0] });
    assert.equal(world().notified, undefined);
});

test("a command the user types in a shell beside an agent is that agent's, and makes the shell none", async () => {
    const kronik = fileURLToPath(new URL('../bin/kronik.js', import.meta.url));
    start('w1:p1');
    change((w) => {
        w.panes.push(pane('w1:p3', 'w1:t1'));
        w.shell = process.pid;
    });
    const typed = (...args) => execFileSync(process.execPath, [kronik, ...args], { env: { ...process.env, HERDR_PANE_ID: 'w1:p3' }, encoding: 'utf8' }).trim();
    assert.equal(typed('name'), 'bender');
    assert.equal(typed('rename', 'PR 7'), 'Renamed tab to "bender: PR 7"');
    assert.deepEqual(given(), { 'w1:p1': 'test-tab-1' });
    // Also where another agent has exited, whose pane has its name still.
    start('w1:p3');
    exit('w1:p3');
    assert.equal(typed('name'), 'bender');
    close('w1:p3');
    change((w) => w.panes.push(pane('w1:p3', 'w1:t1')));
    // One that Herdr doesn't show yet runs it through a process of its own.
    change((w) => (w.shell = 1));
    assert.equal(typed('name'), 'gizmo');
});

test('an agent Herdr does not show counts in its tab while its pane is busy', async () => {
    start('w1:p1');
    await rename('w1:p1', 'A');
    change((w) => {
        w.panes.push(pane('w1:p3', 'w1:t1'));
        w.busy = ['w1:p3'];
    });
    writeState(recordFile('agents', 'w1:p3'), { account: 'test-tab-2', at: 1, pid: process.pid });
    assert.equal(await rename('w1:p1', 'B'), 'bender + gizmo');
    noteStarted('w1:p1');
    exit('w1:p1');
    assert.equal(label(), 'gizmo');
    writeState(recordFile('vacated', 'w1:p1'), { label: 'gizmo' });
    const free = () => findEmptyTab(world().tabs, world().panes, undefined, () => true)?.pane ?? null;
    assert.equal(free(), null, 'no handoff goes there');
    change((w) => (w.busy = []));
    assert.equal(free(), 'w1:p1');
});

test('a shared title outlasts a Herdr that lists no tabs yet', async () => {
    start('w1:p1');
    await rename('w1:p1', 'A');
    start('w1:p3');
    const { tabs } = world();
    change((w) => (w.tabs = []));
    refreshShared();
    change((w) => (w.tabs = tabs));
    exit('w1:p3');
    assert.equal(label(), 'bender: A');
});

test("an agent that moved to Herdr's last tab is freed with it", () => {
    start('w1:p1');
    change((w) => (w.panes[0].tab_id = 'w1:t2'));
    hook('pane.moved', { previous_pane_id: 'w1:p1', pane: world().panes[0] });
    change((w) => Object.assign(w, { tabs: [], panes: [] }));
    hook('tab.closed', { tab_id: 'w1:t2' });
    assert.deepEqual(given(), {});
});

test('the conversion follows the run to a hidden agent, and stops a relay from before it', async () => {
    rmSync(join(state, 'agents-seeded.json'));
    writeState('tabs-seeded.json', { at: 1 });
    writeState(recordFile('tabs', 'w1:t1'), { account: 'test-tab-1', at: 5 });
    writeState(recordFile('runs', 'test-tab-1'), { since: 5, pane: 'w1:p3', tab: 'w1:t1' });
    change((w) => {
        w.panes[0].agent = 'claude';
        w.panes.push(pane('w1:p3', 'w1:t1'));
        w.busy = ['w1:p3'];
    });
    const relay = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)', 'relay', 'run'], { stdio: 'ignore' });
    const gone = new Promise((r) => relay.once('exit', (_, signal) => r(signal)));
    writeFileSync(join(state, 'relay.pid'), String(relay.pid));
    hook('pane.closed', { pane_id: 'w1:p9' });
    assert.equal(given()['w1:p3'], 'test-tab-1');
    assert.equal(await gone, 'SIGTERM');
    // But not another process that has the pid of a relay that died.
    rmSync(join(state, 'agents-seeded.json'));
    writeState(recordFile('tabs', 'w1:t1'), { account: 'test-tab-1', at: 5 });
    const other = spawn('sleep', ['60'], { stdio: 'ignore' });
    writeFileSync(join(state, 'relay.pid'), String(other.pid));
    hook('pane.closed', { pane_id: 'w1:p9' });
    assert.deepEqual(readRecords('tabs'), []);
    other.kill('SIGKILL');
    assert.equal(await new Promise((r) => other.once('exit', (_, signal) => r(signal))), 'SIGKILL');
});

test('a handoff with --split starts the agent in a new pane of the asker\'s tab', async () => {
    start('w1:p1');
    await rename('w1:p1', 'PR 1');
    // A tab it could use again, which --split leaves alone.
    noteStarted('w1:p2');
    start('w1:p2');
    exit('w1:p2');
    assert.ok(isVacated('w1:p2', { label: 'x' }));

    const r = await handoff({ ref: 'PR 2', split: 'down', worktree: false });
    const made = world().panes.at(-1).pane_id;
    assert.deepEqual([r.pane, r.tabId, r.tab], [made, 'w1:t1', `bender + ${r.nick}`]);
    assert.match(r.output, new RegExp(`^Started claude in tab "bender \\+ ${r.nick}" \\(w1:t1\\), new pane ${made}, as ${r.nick}$`));
    assert.deepEqual(world().splits, [['--pane', 'w1:p1', '--direction', 'down', '--cwd', process.cwd(), '--no-focus']]);
    const [[typedIn, command]] = world().typed;
    assert.equal(typedIn, made, 'nothing is typed into a pane that was there');
    assert.match(command, /You were started in a pane of this tab by bender,/);
    assert.deepEqual(running(), { 'w1:p1': 'bender', [made]: r.nick });
    assert.equal(label(), `bender + ${r.nick}`);

    // Once it exits, the tab is the asker's again, and only another --split takes the pane.
    exit(made);
    assert.equal(label(), 'bender: PR 1');
    exit('w1:p1');
    assert.equal(isVacated(made, { label: label() }), false);
});

test("a handoff with --split keeps the user's title, and one that fails frees the account", async () => {
    start('w1:p1');
    await rename('w1:p1', 'PR 1');
    change((w) => (w.tabs[0].label = 'mine'));
    const r = await handoff({ ref: 'PR 2', split: 'right', worktree: false });
    assert.equal(r.tab, 'mine');
    assert.equal(label(), 'mine');

    change((w) => (w.fails = true));
    await assert.rejects(handoff({ ref: 'PR 3', split: 'right', worktree: false }), /claude exited during startup in pane w1:p\d+ of tab "mine"/);
    const failed = world().panes.at(-1).pane_id;
    assert.equal(readRecords('agents').find(([id]) => id === failed)[1].exited, true);
});

test('--split uses a pane again that it opened, once its agent has exited, and no other', async () => {
    const { findFreeSplit } = await import('../src/handoff.js');
    start('w1:p1');
    await rename('w1:p1', 'PR 1');
    // This process's own pid, so that its jobs can be seen.
    change((w) => {
        w.shell = process.pid;
        w.panes.push(pane('w1:p3', 'w1:t1')); // The user's own, idle.
    });
    const { pane: made, nick } = await handoff({ ref: 'PR 2', split: 'right', worktree: false });
    const free = () => findFreeSplit(world().tabs[0], world().panes)?.pane ?? null;
    assert.equal(free(), null, 'its agent runs');
    exit(made);
    assert.equal(free(), null, 'something runs there, such as top');
    change((w) => (w.busy = []));
    assert.equal(free(), made);
    change((w) => (w.panes.at(-1).focused = true));
    assert.equal(free(), null, 'the user is in it');
    change((w) => (w.panes.at(-1).focused = false));

    const again = await handoff({ ref: 'PR 3', split: 'down', worktree: false });
    assert.deepEqual([again.pane, again.nick, again.tab], [made, nick, `bender + ${nick}`]);
    assert.doesNotMatch(again.output, /new pane/);
    assert.equal(world().splits.length, 1);

    // The user's own agent there doesn't free it a second time.
    const quit = () => (change((w) => (w.busy = [])), exit(made));
    quit();
    assert.equal(free(), made);
    start(made);
    quit();
    assert.equal(free(), null);
});

test('--split leaves the pane of a handoff that failed alone until the exit of its agent can no longer come', async () => {
    start('w1:p1');
    change((w) => Object.assign(w, { shell: process.pid, fails: true }));
    const split = () => handoff({ ref: 'PR 2', split: 'right', worktree: false });
    await assert.rejects(split(), /claude exited during startup/);
    const failed = world().panes.at(-1).pane_id;
    change((w) => (w.fails = false));
    const retry = await split();
    assert.notEqual(retry.pane, failed);
    exit(failed); // Seen late: it ends nothing of the retry's.
    assert.equal(running()[retry.pane], retry.nick);

    const [, mark] = readRecords('splits').find(([id]) => id === failed);
    writeState(recordFile('splits', failed), { ...mark, failedAt: Date.now() - 11_000 });
    assert.equal((await split()).pane, failed);
    assert.equal(world().splits.length, 2);
});

test('--split goes by where the panes are once it has an account', async () => {
    start('w1:p1');
    change((w) => (w.shell = process.pid));
    // Runs up to where it waits for an account, then the user does `fn`.
    const splitWhile = (fn) => {
        const done = handoff({ ref: 'PR 2', split: 'right', worktree: false });
        assert.equal(world().typed?.length ?? 0, typed);
        change(fn);
        return done;
    };
    let typed = 0;
    const move = (id, tab) => (w) => Object.assign(w.panes.find((p) => p.pane_id === id), { tab_id: tab, workspace_id: tab.split(':')[0] });
    await assert.rejects(splitWhile(move('w1:p1', 'w2:t1')), /moved to another workspace/);
    change(move('w1:p1', 'w1:t1'));
    const r = await splitWhile(move('w1:p1', 'w1:t2'));
    typed = 1;
    assert.equal(r.tabId, 'w1:t2');
    assert.equal(readRecords('runs').find(([, run]) => run.pane === r.pane)[1].tab, 'w1:t2');

    // A pane it would use again.
    exit(r.pane);
    change((w) => (w.busy = []));
    await assert.rejects(splitWhile(move('w1:p1', 'w1:t1')), /is no longer in the asker's tab/);
    change(move('w1:p1', 'w1:t2'));
    const own = (w) => w.panes.find((p) => p.pane_id === r.pane);
    await assert.rejects(splitWhile((w) => (own(w).focused = true)), /has the focus now/);
    change((w) => (own(w).focused = false));
    await assert.rejects(splitWhile((w) => w.busy.push(r.pane)), /was taken while this handoff started/);
    assert.equal(world().typed.length, 1, 'nothing was typed into it');
    assert.equal(world().splits.length, 1);
    assert.equal(running()[r.pane], undefined);
});

test('--split frees the account when nothing can be typed in its pane, and needs a pane to split', async () => {
    start('w1:p1');
    change((w) => (w.noRun = true));
    await assert.rejects(handoff({ ref: 'PR 2', split: 'right', worktree: false }));
    const failed = world().panes.at(-1).pane_id;
    assert.equal(readRecords('agents').find(([id]) => id === failed)[1].exited, true);
    Object.assign(process.env, { HERDR_WORKSPACE_ID: 'w1' });
    delete process.env.HERDR_PANE_ID;
    await assert.rejects(handoff({ ref: 'PR 2', split: 'right', worktree: false }), /--split needs a Herdr pane/);
    delete process.env.HERDR_WORKSPACE_ID;
});

test('--split notes its pane before the agent has started, so that its exit always frees it', async () => {
    start('w1:p1');
    const done = handoff({ ref: 'PR 2', split: 'right', worktree: false });
    // The handoff now waits for Herdr to show the agent.
    while (!world().typed) await new Promise((r) => setTimeout(r, 20));
    const made = world().panes.at(-1).pane_id;
    assert.deepEqual(readRecords('splits'), [[made, {}]]);
    exit(made);
    assert.deepEqual(readRecords('splits'), [[made, { free: true }]]);
    start(made);
    await done;
    assert.deepEqual(readRecords('splits'), [[made, { free: true }]], 'the handoff leaves what the exit noted');
});

test('a handoff leaves a tab in which an agent started since it was picked, and frees the account', async () => {
    start('w1:p1');
    noteStarted('w1:p2');
    start('w1:p2');
    exit('w1:p2');
    change((w) => {
        w.shell = process.pid;
        w.late = pane('w1:p4', 'w1:t2', 'claude'); // Shown from the second list on.
    });
    await assert.rejects(handoff({ ref: 'PR 2', worktree: false }), /an agent started in tab "x" while this handoff did/);
    assert.equal(world().typed, undefined);
    assert.equal(readRecords('agents').find(([id]) => id === 'w1:p2')[1].exited, true);
});
