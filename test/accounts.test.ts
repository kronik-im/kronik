import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const script = (path: string, body: string) => {
    writeFileSync(path, `#!/usr/bin/env node\n${body}`);
    chmodSync(path, 0o755);
};
const worldFile = join(root, 'world.json');
const listed = join(root, 'accounts.json');
const calls = join(root, 'converse-calls');
// What tab 1's record becomes when the accounts are next listed.
const taking = join(root, 'taking.json');
script(
    process.env.HERDR_BIN_PATH!,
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
    process.env.KRONIK_CONVERSE_BIN!,
    `const fs = require('fs'); const a = process.argv.slice(2);
    if (a[0] === 'accounts' && fs.existsSync(${JSON.stringify(taking)})) fs.renameSync(${JSON.stringify(taking)}, ${JSON.stringify(join(state, 'agents', 'w1%3At1p.json'))});
    if (a[0] === 'accounts') for (const x of JSON.parse(fs.readFileSync(${JSON.stringify(listed)}, 'utf8'))) console.log(JSON.stringify(x));
    else fs.appendFileSync(${JSON.stringify(calls)}, a.join(' ') + '\\n');`,
);

const accountsModule = await import('../dist/accounts.js');
const { assignRunning, accountAt, freeSeats, holdAccount, noteExited, pickAccount, withLock, GRACE_MS, AccountBusyError, NoAccountError } = accountsModule;
const { accountNamed, allAgents, agentAt, agentWithAccount } = await import('../dist/agents.js');
const { hostNamed } = await import('../dist/hosts.js');
const { writeState, recordFile, readRecords } = await import('../dist/config.js');
const { nameList, planNames } = await import('../dist/names.js');
const { accountRole, agentAccounts } = await import('../dist/converse.js');
const { userAccount } = await import('../dist/account-files.js');

// All of it in Herdr.
type InHerdr<F extends (key: string, opts: any) => unknown> = Omit<Parameters<F>[1], 'host'>;
const host = 'herdr';
const assignAccount = (key: string, opts: InHerdr<typeof accountsModule.assignAccount>) => accountsModule.assignAccount(key, { ...opts, host });
const startAt = (key: string, opts: InHerdr<typeof accountsModule.startAt>) => accountsModule.startAt(key, { ...opts, host });
const reserveAccount = (opts: InHerdr<typeof accountsModule.assignAccount>) => accountsModule.reserveAccount({ ...opts, host });
const agentIn = (key: string, opts?: Parameters<typeof agentAt>[2]) => agentAt(hostNamed(host), key, opts);

const setAccounts = (nicks: Record<string, string | null | undefined>) => {
    const list = Object.entries(nicks).map(([name, nick]) => {
        const config = join(root, `${name}.json`);
        writeFileSync(
            config,
            JSON.stringify({
                jid: `${name}@x.org`,
                nick,
                mode: 'bot',
                password: 'kept',
                policy: { rooms: [name.startsWith('other') ? 'other@c.x.org' : 'r@c.x.org'] },
            }),
            { mode: 0o600 },
        );
        return { name, config, jid: `${name}@x.org` };
    });
    writeFileSync(listed, JSON.stringify(list));
    return list;
};
/** Tabs as [id, label, agent]; a tab's id is <workspace>:<tab>. */
const setWorld = (tabs: (readonly [id: string, label: string, agent?: string | null])[], busy: string[] = []) =>
    writeFileSync(
        worldFile,
        JSON.stringify({
            workspaces: [
                { workspace_id: 'w1', label: 'Test' },
                { workspace_id: 'w2', label: 'Other' },
            ],
            tabs: tabs.map(([tab_id, label]) => ({ tab_id, label, workspace_id: tab_id.split(':')[0] })),
            panes: tabs.map(([tab_id, , agent]) => ({ pane_id: `${tab_id}p`, tab_id, workspace_id: tab_id.split(':')[0], agent: agent ?? null })),
            busy,
        }),
    );
const ws = { label: 'Test', room: 'r@c.x.org' };
let accounts: ReturnType<typeof setAccounts>;
beforeEach(() => {
    rmSync(state, { recursive: true, force: true });
    mkdirSync(state);
    mkdirSync(process.env.KRONIK_CONFIG_DIR!, { recursive: true });
    writeFileSync(join(process.env.KRONIK_CONFIG_DIR!, 'config.json'), JSON.stringify({ workspaces: { Test: { room: 'r@c.x.org' } } }));
    writeFileSync(calls, '');
    accounts = setAccounts({ 'test-tab-1': 'bender', 'test-tab-2': 'gizmo', 'other-tab-1': 'marvin' });
});
const given = () => Object.fromEntries(readRecords<{ account: string }>('agents').map(([id, r]) => [id, r?.account]));

test('an agent in a tab with any title gets an account, which no title changes', () => {
    setWorld([
        ['w1:t1', 'support', 'claude'],
        ['w2:t1', 'not set up', 'claude'],
    ]);
    assert.deepEqual(assignRunning(), []);
    assert.deepEqual(given(), { 'w1:t1p': 'test-tab-1' });
    for (const label of ['2. gizmo', 'gizmo: x', '', '7']) {
        setWorld([['w1:t1', label, 'claude']]);
        assignRunning();
        const [agent] = allAgents();
        assert.deepEqual([agent.account, agent.nick], ['test-tab-1', 'bender'], label);
        assert.equal(agentWithAccount('test-tab-1')?.seat.view, 'w1:t1');
        assert.equal(agentWithAccount('test-tab-2'), null);
    }
});

test('a lookup gives no account, and only an agent that starts gets one', () => {
    setWorld([['w1:t1', 'shell']]);
    assert.equal(agentIn('w1:t1p'), null);
    assert.deepEqual(given(), {});
    assert.equal(agentIn('w1:t1p', { assign: true })?.nick, 'bender');
    assert.equal(agentIn('w1:t1p')?.nick, 'bender');
    setWorld([['w2:t1', 'x']]);
    assert.equal(agentIn('w2:t1p', { assign: true }), null);
});

test('agents that start at the same time get different accounts', async () => {
    const n = 8;
    accounts = setAccounts(Object.fromEntries(Array.from({ length: n }, (_, i) => [`test-tab-${i + 1}`, nameList({})[i]])));
    setWorld(Array.from({ length: n }, (_, i) => [`w1:t${i}`, 'x']));
    const run = (i: number) =>
        new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [kronik, 'account'], {
                env: { ...process.env, HERDR_PANE_ID: `w1:t${i}p` },
                stdio: ['ignore', 'pipe', 'inherit'],
            });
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
    assert.equal(
        withLock(() => 'in', { wait: 2000 }),
        'in',
    );
    writeFileSync(join(state, 'tabs.lock'), String(process.ppid));
    assert.throws(() => withLock(() => 'in', { wait: 100 }), new RegExp(`pid ${process.ppid}\\) keeps`));
});

test('an account stays with its tab when the agent restarts, and is free once the tab closes', () => {
    setWorld([
        ['w1:t1', 'a'],
        ['w1:t2', 'b'],
    ]);
    assert.equal(assignAccount('w1:t1p', { ws, accounts }), 'test-tab-1');
    assert.equal(assignAccount('w1:t2p', { ws, accounts }), 'test-tab-2');
    assert.equal(assignAccount('w1:t1p', { ws, accounts }), 'test-tab-1');
    freeSeats(new Set(['w1:t1p']));
    assert.equal(accountAt('w1:t1p', ws, accounts), null);
    assert.equal(assignAccount('w1:t3p', { ws, accounts }), 'test-tab-1');
});

test('with none free, the account of the tab longest without an agent is taken, never one in use', () => {
    const now = Date.now();
    const later = now + GRACE_MS + 10;
    const world: Parameters<typeof setWorld>[0] = [
        ['w1:t1', 'a'],
        ['w1:t2', 'b'],
        ['w1:t3', 'c'],
    ];
    setWorld(world);
    assignAccount('w1:t1p', { ws, accounts, now: now + 5 });
    assignAccount('w1:t2p', { ws, accounts, now });
    assert.throws(() => assignAccount('w1:t3p', { ws, accounts, now }), NoAccountError, 'both agents may still be starting');
    assert.equal(assignAccount('w1:t3p', { ws, accounts, now: later }), 'test-tab-2');
    assert.deepEqual(given(), { 'w1:t1p': 'test-tab-1', 'w1:t3p': 'test-tab-2' });

    setWorld([
        ['w1:t1', 'a', 'claude'],
        ['w1:t2', 'b'],
        ['w1:t3', 'c', 'codex'],
    ]);
    assert.throws(() => assignAccount('w1:t2p', { ws, accounts, now: later * 2 }), /each of the 2 XMPP accounts of "Test" has a running agent/);
    // An agent its launcher hides from Herdr: its run goes on, and its pane is busy.
    setWorld(world, ['w1:t1p']);
    writeState(recordFile('runs', 'test-tab-1'), { since: 1, pane: 'w1:t1p', tab: 'w1:t1' });
    assert.equal(assignAccount('w1:t2p', { ws, accounts, now: later * 2 }), 'test-tab-2');
});

test('the account of an agent that exited is free at once, and that of one that starts there again is kept', () => {
    setWorld([
        ['w1:t1', 'a'],
        ['w1:t2', 'b'],
        ['w1:t3', 'c'],
    ]);
    assignAccount('w1:t1p', { ws, accounts });
    assignAccount('w1:t2p', { ws, accounts });
    noteExited('w1:t2p');
    assert.deepEqual(pickAccount('w1:t3p', { ws, accounts }), { account: 'test-tab-2', from: 'w1:t2p' });
    // The user starts an agent there, which asks for its account before Herdr shows it.
    assert.equal(agentIn('w1:t2p')?.account, 'test-tab-2');
    assert.equal(pickAccount('w1:t3p', { ws, accounts }).from, 'w1:t2p', 'a lookup starts nothing');
    assert.equal(agentIn('w1:t2p', { assign: true })?.account, 'test-tab-2');
    assert.throws(() => pickAccount('w1:t3p', { ws, accounts }), NoAccountError);
    noteExited('w1:t2p');
    assert.equal(assignAccount('w1:t3p', { ws, accounts }), 'test-tab-2');
    assert.throws(() => pickAccount('w1:t2p', { ws, accounts }), NoAccountError, 'the new agent is starting');
});

test('a tab that lost its account to another gets a new one, and a late release leaves a later start alone', () => {
    setWorld([
        ['w1:t1', 'a'],
        ['w1:t2', 'b'],
    ]);
    const now = Date.now();
    assignAccount('w1:t1p', { ws, accounts, now });
    noteExited('w1:t1p', { startedAt: now - 1 });
    assert.ok(holdAccount('w1:t1p', 'test-tab-1'));
    assert.equal(readRecords<{ exited?: boolean }>('agents')[0][1]!.exited, undefined);
    noteExited('w1:t1p', { startedAt: now });
    assert.equal(readRecords<{ exited?: boolean }>('agents')[0][1]?.exited, true);
    // Taken between an agent's look at its account and its hold on it.
    writeState(recordFile('agents', 'w1:t1p'), { account: 'test-tab-2', at: now });
    assert.equal(holdAccount('w1:t1p', 'test-tab-1'), false);
    writeState(recordFile('agents', 'w1:t1p'), { account: 'test-tab-1', at: 1, exited: true });
    writeState(recordFile('agents', 'w1:t2p'), { account: 'test-tab-1', at: now });
    writeFileSync(taking, 'null');
    assert.equal(agentIn('w1:t1p', { assign: true })?.account, 'test-tab-2', 'not the one tab 2 has now');
    // An old record is held again when an agent starts there.
    writeState(recordFile('agents', 'w1:t1p'), { account: 'test-tab-2', at: 1 });
    agentIn('w1:t1p', { assign: true });
    assert.ok(readRecords<{ at: number }>('agents')[0][1]!.at >= now);
});

test('the account of a tab that closed is free at once, though Herdr sent no event, and goes first', () => {
    setWorld([
        ['w1:t1', 'a'],
        ['w1:t2', 'b'],
    ]);
    const now = Date.now();
    assignAccount('w1:t1p', { ws, accounts, now: 1 });
    assignAccount('w1:t2p', { ws, accounts, now });
    setWorld([
        ['w1:t1', 'a'],
        ['w1:t3', 'c'],
    ]);
    assert.equal(assignAccount('w1:t3p', { ws, accounts, now }), 'test-tab-2', "not that of an open tab, though it's unused longer");
    assert.deepEqual(given(), { 'w1:t1p': 'test-tab-1', 'w1:t3p': 'test-tab-2' });
});

test('with none free, the error says when an agent is only starting', () => {
    const now = Date.now();
    setWorld([
        ['w1:t1', 'a', 'claude'],
        ['w1:t2', 'gizmo: PR 2'],
        ['w1:t3', 'c'],
    ]);
    assignAccount('w1:t1p', { ws, accounts, now });
    const held = reserveAccount({ ws, accounts });
    const refused = () => {
        try {
            return assert.fail(`it got ${pickAccount('w1:t3p', { ws, accounts, now }).account}`);
        } catch (e) {
            assert.ok(e instanceof NoAccountError);
            return e.message;
        }
    };
    assert.equal(refused(), 'no XMPP account of "Test" is free: an agent just started in a new tab; try again in two minutes');
    held.give('w1:t2p');
    assert.equal(refused(), 'no XMPP account of "Test" is free: an agent just started in "gizmo: PR 2"; try again in two minutes');
    // Once Herdr shows it, waiting won't help, however recent its start.
    setWorld([
        ['w1:t1', 'a', 'claude'],
        ['w1:t2', 'gizmo: PR 2', 'claude'],
        ['w1:t3', 'c'],
    ]);
    assert.match(refused(), /each of the 2 XMPP accounts of "Test" has a running agent/);
});

test('an account is held for a tab that is about to open', () => {
    setWorld([['w1:t1', 'a']]);
    const first = reserveAccount({ ws, accounts });
    const second = reserveAccount({ ws, accounts });
    assert.notEqual(first.account, second.account);
    freeSeats(new Set());
    first.give('w1:t5p');
    second.release();
    assert.deepEqual(given(), { 'w1:t5p': first.account });
});

test("kronik's own names keep the rules, and others must", () => {
    const names = nameList({});
    assert.ok(names.length >= 90, String(names.length));
    const distance = (a: string, b: string) => {
        let row = [...Array(b.length + 1).keys()];
        for (let i = 1; i <= a.length; i++) {
            const next = [i];
            for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            row = next;
        }
        return row[b.length];
    };
    for (const [i, a] of names.entries())
        for (const b of names.slice(i + 1)) assert.ok(distance(a, b) > 1 && !a.startsWith(b) && !b.startsWith(a), `${a} and ${b} are alike`);
    for (const bad of ['a b', 'x@y', 'a/b', "it's", 'Bender', 'al', 'farTooLong', 'tab-1', 7]) {
        assert.throws(() => nameList({ names: ['gizmo', bad] }), /3 to 8 letters/, String(bad));
    }
    assert.throws(() => nameList({ names: ['gizmo', 'gizmo'] }), /more than once/);
    assert.throws(() => nameList({ names: 'gizmo' }), /must be a list/);
});

test("an account of the user's own in the agents' room is not an agent's", () => {
    accounts = setAccounts({ 'test-admin': 'admin', 'test-yoda': 'yoda', 'test-tab-2': 'gizmo', 'test-groot': 'groot' });
    const mode = (i: number, mode: string) =>
        writeFileSync(accounts[i].config, JSON.stringify({ ...JSON.parse(readFileSync(accounts[i].config, 'utf8')), mode }));
    mode(0, 'as_user');
    writeFileSync(accounts[3].config, 'not json');
    assert.deepEqual(agentAccounts(ws, accounts), ['test-tab-2', 'test-yoda']);

    // Nor is it ever given out, found by name, or taken for an agent's when it is the user's.
    setWorld([
        ['w1:t1', 'x', 'claude'],
        ['w1:t2', 'x', 'claude'],
        ['w1:t3', 'x', 'claude'],
    ]);
    assert.deepEqual(
        [1, 2].map((n) => assignAccount(`w1:t${n}p`, { ws, accounts })),
        ['test-tab-2', 'test-yoda'],
    );
    assert.throws(() => assignAccount('w1:t3p', { ws, accounts }), NoAccountError);
    assert.deepEqual(
        ['yoda', 'gizmo'].map((name) => accountNamed(name, { ws, accounts })),
        ['test-yoda', 'test-tab-2'],
    );
    // Any other may be the name in the config that can't be read.
    assert.throws(() => accountNamed('groot', { ws, accounts }), /test-groot is not valid JSON/);
    assert.deepEqual(
        ['admin', 'nobody'].map((name) => accountNamed(name, { ws, accounts: accounts.slice(0, 3) })),
        [null, null],
    );
    assert.equal(userAccount('test-admin', accounts, { workspaces: { Test: { room: 'r@c.x.org' } } }).name, 'test-admin');
    assert.throws(() => userAccount('test-yoda', accounts, { workspaces: { Test: { room: 'r@c.x.org' } } }), /is an agent's account/);
});

test("a pane's agent gets no other name while its account's config can't be read", () => {
    accounts = setAccounts({ 'test-kitt': 'kitt', 'test-yoda': 'yoda' });
    setWorld([['w1:t1', 'x']]);
    const ws = { label: 'Test', room: 'r@c.x.org' };
    assert.equal(assignAccount('w1:t1p', { ws, accounts }), 'test-kitt');
    const good = readFileSync(accounts[0].config, 'utf8');
    writeFileSync(accounts[0].config, '{');
    assert.throws(() => assignAccount('w1:t1p', { ws, accounts }), /config of test-kitt is not valid JSON/);
    // Another one asked for by name is no matter of that.
    assert.equal(pickAccount('w1:t1p', { ws, accounts, only: 'test-yoda' }).account, 'test-yoda');
    writeFileSync(accounts[0].config, good);
    assert.equal(assignAccount('w1:t1p', { ws, accounts }), 'test-kitt');
});

test("a workspace's agents are the accounts in its room, by nick, whatever the accounts are called", () => {
    const config = {
        workspaces: { Test: { room: 'R@c.x.org ' }, Other: { room: 'other@c.x.org' }, None: {} },
        names: ['bender', 'gizmo', 'kitt', 'yoda', 'groot', 'sagan'],
    };
    accounts = setAccounts({ me: 'groot', yoda: 'yoda', 'test-old': 'kitt', 'other-one': 'kitt' });
    writeFileSync(accounts[0].config, JSON.stringify({ jid: 'Bender@x.org', mode: 'as_user', nick: 'groot', policy: { rooms: ['r@c.x.org'] } }));
    accounts[0].jid = 'Bender@x.org';
    const { agents, free } = planNames(config, accounts, (a) => ({ me: 'groot', yoda: 'yoda' })[a] ?? 'kitt');
    assert.deepEqual(
        agents.map((a) => [a.workspace, a.account, a.name, a.shared]),
        [
            ['Test', 'test-old', 'kitt', true],
            ['Test', 'yoda', 'yoda', false],
            ['Other', 'other-one', 'kitt', true],
        ],
    );
    // Not bender, whose JID a new account would get, nor a name anyone goes by.
    assert.deepEqual(free, ['gizmo', 'sagan']);
});

test("an account in the room whose mode or nick is not an agent's is none, and a workspace without a room says so", () => {
    accounts = setAccounts({ one: 'tab-1', two: undefined, three: 'yoda' });
    writeFileSync(accounts[2].config, JSON.stringify({ nick: 'yoda', policy: { rooms: ['r@c.x.org'] } }));
    assert.deepEqual(agentAccounts(ws, accounts), []);
    assert.deepEqual(
        accounts.map((a) => accountRole(ws, a.name, accounts)),
        ['unset', 'unset', 'unset'],
    );
    setWorld([['w1:t1', 'x']]);
    assert.throws(() => assignAccount('w1:t1p', { ws: { label: 'Test', room: null }, accounts }), /"Test" has no "room" in .*config\.json/);
});

test('an agent whose account loses its nick is reported, and gets no other', () => {
    accounts = setAccounts({ one: 'bender', two: 'gizmo' });
    setWorld([['w1:t1', 'x', 'claude']]);
    assert.deepEqual(assignRunning({ accounts }), []);
    const good = readFileSync(accounts[0].config, 'utf8');
    writeFileSync(accounts[0].config, JSON.stringify({ ...JSON.parse(good), nick: 'tab-1' }));
    const [refused] = assignRunning({ accounts });
    assert.match(refused.error.message, /its XMPP account one can't be used: set "mode" to "bot" and "nick"/);
    assert.deepEqual(given(), { 'w1:t1p': 'one' });
    assert.equal(refused.account, 'one');
    assert.deepEqual(allAgents({ accounts }), []);
    assert.throws(() => assignAccount('w1:t1p', { ws, accounts }), /can't be used/);
    // Once the agent has gone, the pane may have another.
    const record = readRecords('agents')[0][1];
    noteExited('w1:t1p');
    for (const agent of [null, 'claude']) {
        setWorld([['w1:t1', 'x', agent]]);
        assert.equal(pickAccount('w1:t1p', { ws, accounts }).account, 'two');
    }
    writeState(recordFile('agents', 'w1:t1p'), record);
    writeFileSync(accounts[0].config, good);
    assert.deepEqual(
        allAgents({ accounts }).map((a) => a.nick),
        ['bender'],
    );
});

test('kronik names lists the agents of each workspace', () => {
    accounts = setAccounts({ yoda: 'yoda', 'test-tab-1': 'bender', kitt: 'kitt', 'other-kitt': 'kitt' });
    writeFileSync(
        join(process.env.KRONIK_CONFIG_DIR!, 'config.json'),
        JSON.stringify({ workspaces: { Test: { room: 'r@c.x.org' }, Other: { room: 'other@c.x.org' }, New: { room: 'new@c.x.org' } } }),
    );
    const out = execFileSync(process.execPath, [kronik, 'names'], { encoding: 'utf8' });
    assert.equal(
        out,
        `Test  r@c.x.org
  bender    test-tab-1@x.org  (the converse account test-tab-1)
  kitt      kitt@x.org  (another account has that name too)
  yoda      yoda@x.org

Other  other@c.x.org
  kitt      other-kitt@x.org  (the converse account other-kitt; another account has that name too)

New  new@c.x.org
  no agents
`,
    );
});

test('kronik rename and name use the agent name, whatever the title was', () => {
    setWorld([['w1:t1', '4. old', 'claude']]);
    const run = (...args: string[]) =>
        execFileSync(process.execPath, [kronik, ...args], { env: { ...process.env, HERDR_PANE_ID: 'w1:t1p' }, encoding: 'utf8' }).trim();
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
    setWorld([
        ['w1:t1', 'a', 'claude'],
        ['w1:t2', 'b'],
        ['w1:t3', 'c'],
    ]);
    assert.equal(assignAccount('w1:t2p', { ws, accounts, only, now }), only, 'not the lowest free one');
    assert.throws(() => assignAccount('w1:t3p', { ws, accounts, only, now }), AccountBusyError);
    assert.equal(assignAccount('w1:t3p', { ws, accounts, only, now: later }), only, 'the agent in tab 2 has gone');
    assert.equal(accountAt('w1:t2p', ws, accounts), null);
    setWorld([
        ['w1:t1', 'a'],
        ['w1:t2', 'b'],
        ['w1:t3', 'c', 'claude'],
    ]);
    assert.throws(() => assignAccount('w1:t2p', { ws, accounts, only, now: later * 2 }), AccountBusyError);
    setWorld([
        ['w1:t1', 'a'],
        ['w1:t2', 'b'],
        ['w1:t3', 'c'],
    ]);
    assert.equal(assignAccount('w1:t3p', { ws, accounts, only }), only);
    assert.throws(() => assignAccount('w1:t2p', { ws, accounts, only }), AccountBusyError, 'an agent is starting there');
    noteExited('w1:t3p');
    assert.equal(assignAccount('w1:t2p', { ws, accounts, only }), only, 'free as soon as it exits');
});

test("a start in a pane a handoff launched keeps the handoff's time, so it can say that it failed", () => {
    const accounts = setAccounts({ 'test-tab-1': 'bender', 'test-tab-2': 'gizmo' });
    setWorld([
        ['w1:t1', 'a'],
        ['w1:t2', 'b'],
    ]);
    const startedAt = Date.now() - 5000;
    const only = assignAccount('w1:t1p', { ws, accounts, now: startedAt });
    writeState(recordFile('runs', only), { since: startedAt, pane: 'w1:t1p', tab: 'w1:t1' });
    startAt('w1:t1p', { ws, accounts, pid: process.pid });
    noteExited('w1:t1p', { startedAt });
    writeState(recordFile('runs', only), null);
    assert.equal(assignAccount('w1:t2p', { ws, accounts, only }), only);
    // By hand, the start is now.
    startAt('w1:t2p', { ws, accounts, pid: process.pid });
    noteExited('w1:t2p', { startedAt });
    assert.throws(() => assignAccount('w1:t1p', { ws, accounts, only }), AccountBusyError);
});
