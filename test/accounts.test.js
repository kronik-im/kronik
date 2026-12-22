import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'kronik-accounts-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const state = join(root, 'state');
const kronik = fileURLToPath(new URL('../bin/kronik.js', import.meta.url));
Object.assign(process.env, {
    KRONIK_STATE_DIR: state,
    KRONIK_CONFIG_DIR: join(root, 'config'),
    HERDR_BIN_PATH: join(root, 'herdr'),
    KRONIK_CONVERSE_BIN: join(root, 'converse'),
    HERDR_ENV: '1',
});
delete process.env.KRONIK_SOCKET;
delete process.env.CONVERSE_SOCKET;
delete process.env.CONVERSE_ACCOUNT;

// A Herdr whose tabs and panes are in a file, so that a test can change them,
// and a converse with the accounts in another.
const script = (path, body) => {
    writeFileSync(path, `#!/usr/bin/env node\n${body}`);
    chmodSync(path, 0o755);
};
const worldFile = join(root, 'world.json');
const listed = join(root, 'accounts.json');
const calls = join(root, 'converse-calls');
// What tab 1's record becomes when the accounts are next listed.
const taking = join(root, 'taking.json');
script(
    process.env.HERDR_BIN_PATH,
    `const fs = require('fs'); const f = ${JSON.stringify(worldFile)};
    const w = JSON.parse(fs.readFileSync(f, 'utf8')); const [noun, verb, id, arg] = process.argv.slice(2);
    const tab = w.tabs.find((t) => t.tab_id === id); let r = {};
    if (verb === 'list') r = { [noun + 's']: w[noun + 's'] };
    else if (verb === 'get') r = { [noun]: w[noun + 's'].find((x) => x[noun + '_id'] === id) };
    else if (verb === 'rename') { tab.label = arg; fs.writeFileSync(f, JSON.stringify(w)); r = { tab }; }
    else if (verb === 'process-info') { const busy = w.busy.includes(arg); r = { process_info: { shell_pid: 1, foreground_processes: [{ pid: busy ? 2 : 1 }] } }; }
    console.log(JSON.stringify({ result: r }));`,
);
script(
    process.env.KRONIK_CONVERSE_BIN,
    `const fs = require('fs'); const a = process.argv.slice(2);
    if (a[0] === 'accounts' && fs.existsSync(${JSON.stringify(taking)})) fs.renameSync(${JSON.stringify(taking)}, ${JSON.stringify(join(state, 'tabs', 'w1%3At1.json'))});
    if (a[0] === 'accounts') for (const x of JSON.parse(fs.readFileSync(${JSON.stringify(listed)}, 'utf8'))) console.log(JSON.stringify(x));
    else fs.appendFileSync(${JSON.stringify(calls)}, a.join(' ') + '\\n');`,
);

const { assignAccount, assignRunning, accountOfTab, freeTabs, holdAccount, noteExited, pickAccount, reserveAccount, withLock, GRACE_MS, AccountBusyError, NoAccountError, startInTab } = await import('../src/accounts.js');
const { allAgents, agentForTab, tabForAccount } = await import('../src/agents.js');
const { writeState, recordFile, readRecords } = await import('../src/config.js');
const { delegatesOf } = await import('../src/runs.js');
const { nameList, planNames, agentNames } = await import('../src/names.js');

const setAccounts = (nicks) => {
    const list = Object.entries(nicks).map(([name, nick]) => {
        const config = join(root, `${name}.json`);
        writeFileSync(config, JSON.stringify({ jid: `${name}@x.org`, nick, password: 'kept', policy: { rooms: ['r@c.x.org'] } }), { mode: 0o600 });
        return { name, config, jid: `${name}@x.org` };
    });
    writeFileSync(listed, JSON.stringify(list));
    return list;
};
/** Tabs as [id, label, agent]; a tab's id is <workspace>:<tab>. */
const setWorld = (tabs, busy = []) =>
    writeFileSync(
        worldFile,
        JSON.stringify({
            workspaces: [{ workspace_id: 'w1', label: 'Test' }, { workspace_id: 'w2', label: 'Other' }],
            tabs: tabs.map(([tab_id, label]) => ({ tab_id, label, workspace_id: tab_id.split(':')[0] })),
            panes: tabs.map(([tab_id, , agent]) => ({ pane_id: `${tab_id}p`, tab_id, workspace_id: tab_id.split(':')[0], agent: agent ?? null })),
            busy,
        }),
    );
const ws = { label: 'Test', account_prefix: 'test' };
let accounts;
beforeEach(() => {
    rmSync(state, { recursive: true, force: true });
    mkdirSync(state);
    mkdirSync(process.env.KRONIK_CONFIG_DIR, { recursive: true });
    writeFileSync(join(process.env.KRONIK_CONFIG_DIR, 'config.json'), JSON.stringify({ workspaces: { Test: {} } }));
    writeFileSync(calls, '');
    writeState('tabs-seeded.json', { at: 1 });
    accounts = setAccounts({ 'test-tab-1': 'bender', 'test-tab-2': 'gizmo', 'other-tab-1': 'marvin' });
});
const given = () => Object.fromEntries(readRecords('tabs').map(([id, r]) => [id, r.account]));

test('an agent in a tab with any title gets an account, which no title changes', () => {
    setWorld([['w1:t1', 'support', 'claude'], ['w2:t1', 'not set up', 'claude']]);
    assert.deepEqual(assignRunning(), []);
    assert.deepEqual(given(), { 'w1:t1': 'test-tab-1' });
    for (const label of ['2. gizmo', 'gizmo: x', '', '7']) {
        setWorld([['w1:t1', label, 'claude']]);
        assignRunning();
        const [agent] = allAgents();
        assert.deepEqual([agent.account, agent.nick], ['test-tab-1', 'bender'], label);
        assert.equal(tabForAccount('test-tab-1').tab.tab_id, 'w1:t1');
        assert.equal(tabForAccount('test-tab-2'), null);
    }
});

test('a lookup gives no account, and only an agent that starts gets one', () => {
    setWorld([['w1:t1', 'shell']]);
    assert.equal(agentForTab('w1:t1'), null);
    assert.deepEqual(given(), {});
    assert.equal(agentForTab('w1:t1', { assign: true }).nick, 'bender');
    assert.equal(agentForTab('w1:t1').nick, 'bender');
    setWorld([['w2:t1', 'x']]);
    assert.equal(agentForTab('w2:t1', { assign: true }), null);
});

test('agents that start at the same time get different accounts', async () => {
    const n = 8;
    accounts = setAccounts(Object.fromEntries(Array.from({ length: n }, (_, i) => [`test-tab-${i + 1}`, undefined])));
    setWorld(Array.from({ length: n }, (_, i) => [`w1:t${i}`, 'x']));
    const run = (i) =>
        new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [kronik, 'account'], { env: { ...process.env, HERDR_TAB_ID: `w1:t${i}` }, stdio: ['ignore', 'pipe', 'inherit'] });
            let out = '';
            child.stdout.on('data', (d) => (out += d));
            child.on('close', (code) => (code ? reject(new Error(`exit ${code}`)) : resolve(out.trim())));
        });
    const got = await Promise.all(Array.from({ length: n }, (_, i) => run(i)));
    assert.equal(new Set(got).size, n, got.join(' '));
    assert.ok(!existsSync(join(state, 'tabs.lock')));
});

test('the lock of a process that died is taken over, and a live one is waited for', () => {
    const dead = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
    writeFileSync(join(state, 'tabs.lock'), String(dead));
    assert.equal(withLock(() => 'in', { wait: 2000 }), 'in');
    writeFileSync(join(state, 'tabs.lock'), String(process.ppid));
    assert.throws(() => withLock(() => 'in', { wait: 100 }), new RegExp(`pid ${process.ppid}\\) keeps`));
});

test('an account stays with its tab when the agent restarts, and is free once the tab closes', () => {
    setWorld([['w1:t1', 'a'], ['w1:t2', 'b']]);
    assert.equal(assignAccount('w1:t1', { ws, accounts }), 'test-tab-1');
    assert.equal(assignAccount('w1:t2', { ws, accounts }), 'test-tab-2');
    assert.equal(assignAccount('w1:t1', { ws, accounts }), 'test-tab-1');
    freeTabs((id) => id !== 'w1:t1');
    assert.equal(accountOfTab('w1:t1', 'test'), null);
    assert.equal(assignAccount('w1:t3', { ws, accounts }), 'test-tab-1');
});

test('with none free, the account of the tab longest without an agent is taken, never one in use', () => {
    const now = Date.now();
    const later = now + GRACE_MS + 10;
    const world = [['w1:t1', 'a'], ['w1:t2', 'b'], ['w1:t3', 'c']];
    setWorld(world);
    assignAccount('w1:t1', { ws, accounts, now: now + 5 });
    assignAccount('w1:t2', { ws, accounts, now });
    assert.throws(() => assignAccount('w1:t3', { ws, accounts, now }), NoAccountError, 'both agents may still be starting');
    writeState(recordFile('panes', 'w1:t2p'), { account: 'test-tab-2', tab: 'w1:t2' });
    assert.equal(assignAccount('w1:t3', { ws, accounts, now: later }), 'test-tab-2');
    assert.deepEqual(given(), { 'w1:t1': 'test-tab-1', 'w1:t3': 'test-tab-2' });
    assert.deepEqual(readRecords('panes'), [], "the old tab's closing won't log the account out");

    setWorld([['w1:t1', 'a', 'claude'], ['w1:t2', 'b'], ['w1:t3', 'c', 'codex']]);
    assert.throws(() => assignAccount('w1:t2', { ws, accounts, now: later * 2 }), /each of the 2 XMPP accounts of "Test" has a running agent/);
    // An agent its launcher hides from Herdr: its run goes on, and its pane is busy.
    setWorld(world, ['w1:t1p']);
    writeState(recordFile('runs', 'test-tab-1'), { since: 1, pane: 'w1:t1p', tab: 'w1:t1' });
    assert.equal(assignAccount('w1:t2', { ws, accounts, now: later * 2 }), 'test-tab-2');
});

test('the account of an agent that exited is free at once, and that of one that starts there again is kept', () => {
    setWorld([['w1:t1', 'a'], ['w1:t2', 'b'], ['w1:t3', 'c']]);
    assignAccount('w1:t1', { ws, accounts });
    assignAccount('w1:t2', { ws, accounts });
    noteExited('w1:t2');
    assert.deepEqual(pickAccount('w1:t3', { ws, accounts }), { account: 'test-tab-2', from: 'w1:t2' });
    // The user starts an agent there, which asks for its account before Herdr shows it.
    assert.equal(agentForTab('w1:t2').account, 'test-tab-2');
    assert.equal(pickAccount('w1:t3', { ws, accounts }).from, 'w1:t2', 'a lookup starts nothing');
    assert.equal(agentForTab('w1:t2', { assign: true }).account, 'test-tab-2');
    assert.throws(() => pickAccount('w1:t3', { ws, accounts }), NoAccountError);
    noteExited('w1:t2');
    assert.equal(assignAccount('w1:t3', { ws, accounts }), 'test-tab-2');
    assert.throws(() => pickAccount('w1:t2', { ws, accounts }), NoAccountError, 'the new agent is starting');
});

test('a tab that lost its account to another gets a new one, and a late release leaves a later start alone', () => {
    setWorld([['w1:t1', 'a'], ['w1:t2', 'b']]);
    const now = Date.now();
    assignAccount('w1:t1', { ws, accounts, now });
    noteExited('w1:t1', { startedAt: now - 1 });
    assert.ok(holdAccount('w1:t1', 'test-tab-1'));
    assert.equal(readRecords('tabs')[0][1].exited, undefined);
    noteExited('w1:t1', { startedAt: now });
    assert.equal(readRecords('tabs')[0][1].exited, true);
    // Taken between an agent's look at its account and its hold on it.
    writeState(recordFile('tabs', 'w1:t1'), { account: 'test-tab-2', at: now });
    assert.equal(holdAccount('w1:t1', 'test-tab-1'), false);
    writeState(recordFile('tabs', 'w1:t1'), { account: 'test-tab-1', at: 1, exited: true });
    writeState(recordFile('tabs', 'w1:t2'), { account: 'test-tab-1', at: now });
    writeFileSync(taking, 'null');
    assert.equal(agentForTab('w1:t1', { assign: true }).account, 'test-tab-2', 'not the one tab 2 has now');
    // An old record is held again when an agent starts there.
    writeState(recordFile('tabs', 'w1:t1'), { account: 'test-tab-2', at: 1 });
    agentForTab('w1:t1', { assign: true });
    assert.ok(readRecords('tabs')[0][1].at >= now);
});

test('the account of a tab that closed is free at once, though Herdr sent no event, and goes first', () => {
    setWorld([['w1:t1', 'a'], ['w1:t2', 'b']]);
    const now = Date.now();
    assignAccount('w1:t1', { ws, accounts, now: 1 });
    assignAccount('w1:t2', { ws, accounts, now });
    setWorld([['w1:t1', 'a'], ['w1:t3', 'c']]);
    assert.equal(assignAccount('w1:t3', { ws, accounts, now }), 'test-tab-2', "not that of an open tab, though it's unused longer");
    assert.deepEqual(given(), { 'w1:t1': 'test-tab-1', 'w1:t3': 'test-tab-2' });
});

test('with none free, the error says when an agent is only starting', () => {
    const now = Date.now();
    setWorld([['w1:t1', 'a', 'claude'], ['w1:t2', 'gizmo: PR 2'], ['w1:t3', 'c']]);
    assignAccount('w1:t1', { ws, accounts, now });
    const held = reserveAccount({ ws, accounts });
    const refused = () => {
        try {
            return pickAccount('w1:t3', { ws, accounts, now });
        } catch (e) {
            assert.ok(e instanceof NoAccountError);
            return e.message;
        }
    };
    assert.equal(refused(), 'no XMPP account of "Test" is free: an agent just started in a new tab; try again in two minutes');
    held.give('w1:t2');
    assert.equal(refused(), 'no XMPP account of "Test" is free: an agent just started in "gizmo: PR 2"; try again in two minutes');
    // Once Herdr shows it, waiting won't help, however recent its start.
    setWorld([['w1:t1', 'a', 'claude'], ['w1:t2', 'gizmo: PR 2', 'claude'], ['w1:t3', 'c']]);
    assert.match(refused(), /each of the 2 XMPP accounts of "Test" has a running agent/);
});

test('an account is held for a tab that is about to open', () => {
    setWorld([['w1:t1', 'a']]);
    const first = reserveAccount({ ws, accounts });
    const second = reserveAccount({ ws, accounts });
    assert.notEqual(first.account, second.account);
    freeTabs((id) => id === 'w1:t1');
    first.give('w1:t5');
    second.release();
    assert.deepEqual(given(), { 'w1:t5': first.account });
});

test('the tabs open at the changeover keep the accounts their numbers gave them, once', () => {
    rmSync(join(state, 'tabs-seeded.json'));
    writeState(recordFile('vacated', 'test-tab-1'), { tab: 'w1:t9', label: '1. Done' });
    writeState(recordFile('handoffs/test-tab-2', 'tab-1'), true);
    setWorld([['w1:t1', '2. Old'], ['w1:t2', '2. PR 3', 'claude'], ['w1:t3', 'support', 'claude'], ['w2:t1', '1. x', 'claude']]);
    assert.deepEqual(assignRunning(), []);
    assert.deepEqual(given(), { 'w1:t2': 'test-tab-2', 'w1:t3': 'test-tab-1' });
    assert.deepEqual(readRecords('vacated'), [['w1:t9', { label: '1. Done' }]]);
    assert.deepEqual([...delegatesOf('test-tab-2')], ['test-tab-1']);
    freeTabs(() => false);
    setWorld([['w1:t4', '2. Later', 'claude']]);
    assignRunning();
    assert.deepEqual(given(), { 'w1:t4': 'test-tab-1' }, 'a number means nothing any more');
});

test("kronik's own names keep the rules, and others must", () => {
    const names = nameList({});
    assert.ok(names.length >= 90, String(names.length));
    const distance = (a, b) => {
        let row = [...Array(b.length + 1).keys()];
        for (let i = 1; i <= a.length; i++) {
            const next = [i];
            for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            row = next;
        }
        return row[b.length];
    };
    for (const [i, a] of names.entries()) for (const b of names.slice(i + 1)) assert.ok(distance(a, b) > 1 && !a.startsWith(b) && !b.startsWith(a), `${a} and ${b} are alike`);
    for (const bad of ['a b', 'x@y', 'a/b', "it's", 'Bender', 'al', 'farTooLong', 'tab-1', 7]) {
        assert.throws(() => nameList({ names: ['gizmo', bad] }), /3 to 8 letters/, String(bad));
    }
    assert.throws(() => nameList({ names: ['gizmo', 'gizmo'] }), /more than once/);
    assert.throws(() => nameList({ names: 'gizmo' }), /must be a list/);
});

test('every agent account gets a name no other has, and keeps the one it has', () => {
    const config = { workspaces: { A: {}, B: { account_prefix: 'b' } }, names: ['bender', 'gizmo', 'jeeves', 'marvin'] };
    const nicks = { jc: 'jeeves', 'a-tab-1': 'bender', 'a-tab-2': 'tab-2', 'b-tab-1': 'bender', 'c-tab-1': 'tab-1' };
    const all = Object.keys(nicks).map((name) => ({ name }));
    assert.deepEqual(planNames(config, all, (a) => nicks[a]), [
        { account: 'a-tab-1', name: 'bender' },
        { account: 'a-tab-2', name: 'gizmo', was: 'tab-2' },
        { account: 'b-tab-1', name: 'marvin', was: 'bender' },
    ]);
    assert.throws(() => planNames({ ...config, names: ['gizmo'] }, all, (a) => nicks[a]), /more agent accounts than names/);
});

test('names are written to the converse configs only with assign, leaving the rest', () => {
    accounts = setAccounts({ 'test-tab-1': 'bender', 'test-tab-2': 'tab-2', 'other-tab-1': 'tab-1' });
    const file = accounts[1].config;
    const before = readFileSync(file, 'utf8');
    assert.deepEqual(agentNames().plan.map((p) => p.name), ['bender', 'gizmo']);
    assert.equal(readFileSync(file, 'utf8'), before);
    agentNames({ assign: true });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...JSON.parse(before), nick: 'gizmo' });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(accounts[2].config, 'utf8')).nick, 'tab-1', 'a workspace not configured');
    assert.equal(readFileSync(calls, 'utf8'), 'daemon stop --account test-tab-2\n');
    assert.deepEqual(agentNames({ assign: true }).plan, [{ account: 'test-tab-1', name: 'bender' }, { account: 'test-tab-2', name: 'gizmo' }]);
});

test('kronik rename and name use the agent name, whatever the title was', () => {
    setWorld([['w1:t1', '4. old', 'claude']]);
    const run = (...args) => execFileSync(process.execPath, [kronik, ...args], { env: { ...process.env, HERDR_TAB_ID: 'w1:t1' }, encoding: 'utf8' }).trim();
    assert.equal(run('name'), 'bender');
    assert.equal(run('rename', 'PR 7'), 'Renamed tab to "bender: PR 7"');
    assert.equal(run('rename', 'PR 8'), 'Renamed tab to "bender: PR 8"');
    assert.equal(run('tab'), 'bender: PR 8');
});

test('one account can be asked for, and is refused while an agent uses it', () => {
    const accounts = setAccounts({ 'test-tab-1': 'bender', 'test-tab-2': 'gizmo' });
    const only = 'test-tab-2';
    const now = Date.now();
    const later = now + 2 * GRACE_MS;
    setWorld([['w1:t1', 'a', 'claude'], ['w1:t2', 'b'], ['w1:t3', 'c']]);
    assert.equal(assignAccount('w1:t2', { ws, accounts, only, now }), only, 'not the lowest free one');
    assert.throws(() => assignAccount('w1:t3', { ws, accounts, only, now }), AccountBusyError);
    assert.equal(assignAccount('w1:t3', { ws, accounts, only, now: later }), only, 'the agent in tab 2 has gone');
    assert.equal(accountOfTab('w1:t2', 'test'), null);
    setWorld([['w1:t1', 'a'], ['w1:t2', 'b'], ['w1:t3', 'c', 'claude']]);
    assert.throws(() => assignAccount('w1:t2', { ws, accounts, only, now: later * 2 }), AccountBusyError);
    setWorld([['w1:t1', 'a'], ['w1:t2', 'b'], ['w1:t3', 'c']]);
    assert.equal(assignAccount('w1:t3', { ws, accounts, only }), only);
    assert.throws(() => assignAccount('w1:t2', { ws, accounts, only }), AccountBusyError, 'an agent is starting there');
    noteExited('w1:t3');
    assert.equal(assignAccount('w1:t2', { ws, accounts, only }), only, 'free as soon as it exits');
});

test("a start in a pane a handoff launched keeps the handoff's time, so it can say that it failed", () => {
    const accounts = setAccounts({ 'test-tab-1': 'bender', 'test-tab-2': 'gizmo' });
    setWorld([['w1:t1', 'a'], ['w1:t2', 'b']]);
    const startedAt = Date.now() - 5000;
    const only = assignAccount('w1:t1', { ws, accounts, now: startedAt });
    writeState(recordFile('runs', only), { since: startedAt, pane: 'w1:t1p', tab: 'w1:t1' });
    startInTab('w1:t1', { ws, accounts, pane: 'w1:t1p' });
    noteExited('w1:t1', { startedAt });
    writeState(recordFile('runs', only), null);
    assert.equal(assignAccount('w1:t2', { ws, accounts, only }), only);
    // By hand, the start is now.
    startInTab('w1:t2', { ws, accounts, pane: 'w1:t2p' });
    noteExited('w1:t2', { startedAt });
    assert.throws(() => assignAccount('w1:t1', { ws, accounts, only }), AccountBusyError);
});

test('a tab that becomes another agent leaves no pane record of the one before', () => {
    const accounts = setAccounts({ 'test-tab-1': 'bender', 'test-tab-2': 'gizmo' });
    setWorld([['w1:t1', 'a'], ['w1:t2', 'b']]);
    assignAccount('w1:t1', { ws, accounts });
    writeState(recordFile('panes', 'w1:t1p'), { account: 'test-tab-1', tab: 'w1:t1' });
    assignAccount('w1:t1', { ws, accounts });
    assert.equal(readRecords('panes').length, 1, 'the same agent again');
    assignAccount('w1:t1', { ws, accounts, only: 'test-tab-2' });
    assert.deepEqual(readRecords('panes'), []);
});
