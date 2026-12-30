import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'kronik-runs-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
process.env.KRONIK_STATE_DIR = join(root, 'state');

const { beginRun, ensureRuns, runSince, endRuns, recordDelegate, delegatesOf } = await import('../dist/runs.js');
const { enqueue, flush } = await import('../dist/queue.js');
const kronik = fileURLToPath(new URL('../bin/kronik.js', import.meta.url));

test('a new run forgets the earlier delegates and undelivered room posts, not direct messages', () => {
    recordDelegate('a-tab-3', 'a-tab-5');
    recordDelegate('a-tab-1', 'a-tab-3');
    const since = Date.parse('2026-12-19T19:37:00Z');
    enqueue('a-tab-3', '1', 'old post', { postedAt: '2026-12-14T10:00:00Z' });
    enqueue('a-tab-3', '2', 'dm');
    enqueue('a-tab-3', '3', 'new post', { postedAt: '2026-12-19T19:37:01Z' });
    beginRun('a-tab-3', { pane: 'p3', tab: 't3', since });
    assert.equal(delegatesOf('a-tab-3').size, 0);
    assert.deepEqual([...delegatesOf('a-tab-1')], ['a-tab-3']);
    const got: string[] = [];
    flush('a-tab-3', (t) => got.push(...t.split('\n')));
    assert.deepEqual(got.sort(), ['dm', 'new post']);
});

const agent = (account: string, pane: string, tab: string) => ({ account, pane: { pane_id: pane }, tab: { tab_id: tab } });

test('a run lasts until its agent is gone or another pane has the agent', () => {
    const since = Date.parse('2026-12-19T19:37:00Z');
    beginRun('b-tab-1', { pane: 'p1', tab: 't1', since });
    recordDelegate('b-tab-1', 'b-tab-2');
    ensureRuns([agent('b-tab-1', 'p1', 't1')]);
    assert.equal(runSince('b-tab-1'), since);
    assert.equal(delegatesOf('b-tab-1').size, 1);
    endRuns((run) => run.pane !== 'other');
    assert.equal(runSince('b-tab-1'), since);
    endRuns((run) => run.pane !== 'p1');
    assert.equal(runSince('b-tab-1'), null);
    ensureRuns([agent('b-tab-1', 'p1', 't1')]);
    assert.ok(runSince('b-tab-1')! > since);
    assert.equal(delegatesOf('b-tab-1').size, 0);
    beginRun('b-tab-1', { pane: 'p1', tab: 't1', since });
    ensureRuns([agent('b-tab-1', 'p7', 't7')]);
    assert.ok(runSince('b-tab-1')! > since);
});

const ROOM = 'test@muc.example.org';
const iso = (ms: number) => new Date(ms).toISOString();

// A workspace with one agent, in tab 1, and what its account hasn't seen.
// `converse watch` prints that and stays, as the real one does.
// The daemon refuses the first `refusals` lookups of the room's occupants, as
// it does before it has joined.
function fakeWorld(
    name: string,
    { unseen, delegates = [], refusals = 0 }: { unseen: { nick?: string; [key: string]: unknown }[]; delegates?: string[]; refusals?: number },
) {
    const dir = join(root, name);
    const state = join(dir, 'state');
    mkdirSync(join(dir, 'config'), { recursive: true });
    mkdirSync(state, { recursive: true });
    writeFileSync(join(dir, 'config', 'config.json'), JSON.stringify({ workspaces: { Test: { room: ROOM } } }));
    writeFileSync(join(dir, 'account.json'), JSON.stringify({ owner: 'me@example.org', mode: 'bot', nick: 'bender', policy: { rooms: [ROOM] } }));
    const handoffs = join(state, 'handoffs', 'test-tab-1');
    mkdirSync(handoffs, { recursive: true });
    for (const account of delegates) writeFileSync(join(handoffs, `${account}.json`), '{}');
    mkdirSync(join(state, 'agents'));
    writeFileSync(join(state, 'agents', 'p1.json'), JSON.stringify({ account: 'test-tab-1', at: 1 }));
    const script = (cmd: string, body: string) => {
        writeFileSync(join(dir, cmd), `#!/usr/bin/env node\n${body}`);
        chmodSync(join(dir, cmd), 0o755);
        return join(dir, cmd);
    };
    const pane = { pane_id: 'p1', tab_id: 't1', workspace_id: 'w1', agent: 'codex', agent_status: 'idle' };
    const tab = { tab_id: 't1', workspace_id: 'w1', label: 'Task' };
    const workspace = { workspace_id: 'w1', label: 'Test' };
    const herdr = {
        'workspace list': { workspaces: [workspace] },
        'workspace get': { workspace },
        'tab list': { tabs: [tab] },
        'tab get': { tab },
        'pane list': { panes: [pane, { pane_id: 'p2', tab_id: 't2', workspace_id: 'w1' }] },
        'pane get': { pane },
        'agent prompt': {},
    };
    const prompts = join(dir, 'prompts');
    writeFileSync(prompts, '');
    const herdrBin = script(
        'herdr',
        `const a = process.argv.slice(2);\nif (a[1] === 'prompt') require('fs').appendFileSync(${JSON.stringify(prompts)}, a[3] + '\\n');\n` +
            `console.log(JSON.stringify({ result: ${JSON.stringify(herdr)}[a.slice(0, 2).join(' ')] }));\n`,
    );
    const msgs = unseen.map((m, i) => ({
        type: 'message',
        message: { id: `m${i}`, conversation: ROOM, from: `${ROOM}/${m.nick}`, direction: 'incoming', ...m },
    }));
    const occupants = ['bender', 'tab-2', 'tab-5'].map((nick) => ({ nick, jid: `${nick}@example.org`, affiliation: 'member' }));
    occupants.push({ nick: 'guest', jid: 'guest@example.org', affiliation: 'none' });
    const converseBin = script(
        'converse',
        `const print = (l) => l.forEach((x) => console.log(JSON.stringify(x)));\nconst a = process.argv.slice(2);\n` +
            `if (a[0] === 'accounts') print(['1', '5'].map((n) => ({ name: 'test-tab-' + n, config: ${JSON.stringify(join(dir, 'account.json'))}, jid: 'tab-' + n + '@example.org' })));\n` +
            `if (a[0] === 'rooms') { const fs = require('fs'); const f = ${JSON.stringify(join(dir, 'lookups'))}; fs.appendFileSync(f, 'x'); if (fs.readFileSync(f, 'utf8').length <= ${refusals}) { console.error("We aren't in that room"); process.exit(3); } }\n` +
            `if (a[0] === 'rooms') print(${JSON.stringify(occupants)});\n` +
            `if (a[0] === 'daemon') { const fs = require('fs'); const t = ${JSON.stringify(join(state, 'agents', 'p1.json'))}; if (fs.existsSync(t)) fs.copyFileSync(t, ${JSON.stringify(join(dir, 'tab-at-logout'))}); }\n` +
            `if (a[0] === 'watch') { require('fs').appendFileSync(${JSON.stringify(join(dir, 'watches'))}, process.pid + '\\n'); print(${JSON.stringify(msgs)}); setInterval(() => {}, 1000); }\n`,
    );
    const env = {
        ...process.env,
        KRONIK_STATE_DIR: state,
        KRONIK_CONFIG_DIR: join(dir, 'config'),
        KRONIK_RUNTIME_DIR: join(dir, 'run'),
        HERDR_BIN_PATH: herdrBin,
        KRONIK_CONVERSE_BIN: converseBin,
    };
    const runFile = join(state, 'runs', 'test-tab-1.json');
    let log = '';
    return {
        env,
        runFile,
        log: () => log,
        lookups: () => readFileSync(join(dir, 'lookups'), 'utf8').length,
        // The pids of the watches the relay has started.
        watches: () => (existsSync(join(dir, 'watches')) ? readFileSync(join(dir, 'watches'), 'utf8').trim().split('\n').map(Number) : []),
        setRun: (since: number) => {
            mkdirSync(join(state, 'runs'), { recursive: true });
            writeFileSync(runFile, JSON.stringify({ since, pane: 'p1', tab: 't1' }));
        },
        hook: (event: string, data: object) =>
            execFileSync(process.execPath, [kronik, 'hook'], {
                env: { ...env, HERDR_PLUGIN_EVENT: event, HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data }) },
                stdio: 'pipe',
            }),
        typed: () => readFileSync(prompts, 'utf8').trim().split('\n').filter(Boolean),
        // Run the relay until it has typed `last`; what it typed.
        relay: async (last: string) => {
            const child = spawn(process.execPath, [kronik, 'relay', 'run'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
            log = '';
            child.stdout.on('data', (d) => (log += d));
            try {
                const end = Date.now() + 15_000;
                while (!readFileSync(prompts, 'utf8').includes(last)) {
                    if (Date.now() > end) assert.fail(`the relay never typed it:\n${log}`);
                    await new Promise((r) => setTimeout(r, 50));
                }
            } finally {
                const exited = new Promise((r) => child.once('exit', r));
                child.kill();
                await exited;
            }
            return readFileSync(prompts, 'utf8').trim().split('\n').filter(Boolean);
        },
    };
}

const DAY = 86_400_000;

test('an agent the user starts after days offline gets no old room posts, only the direct message', async () => {
    const now = Date.now();
    const world = fakeWorld('fresh', {
        delegates: ['test-tab-5'],
        unseen: [
            { nick: 'tab-2', body: 'bender: please merge', time: iso(now - 5 * DAY) },
            { nick: 'tab-5', body: 'Opened PR 9', time: iso(now - DAY) },
            { conversation: 'me@example.org', from: 'me@example.org/phone', body: 'a word', time: iso(now - DAY) },
            { nick: 'tab-5', body: 'Opened PR 10', time: iso(now + 60_000) },
            { nick: 'tab-2', body: 'bender: hello', time: iso(now + 60_000) },
        ],
    });
    assert.deepEqual(await world.relay('[room tab-2 m4]: bender: hello'), ['[dm me m2]: a word', '[room tab-2 m4]: bender: hello']);
});

test('a running agent gets what was posted while the relay was down, and since its handoff began', async () => {
    const now = Date.now();
    const world = fakeWorld('running', {
        delegates: ['test-tab-5'],
        unseen: [
            { nick: 'tab-2', body: 'bender: before', time: iso(now - 3 * 3_600_000) },
            { nick: 'tab-2', body: 'bender: after', time: iso(now - 3_600_000) },
            { nick: 'tab-5', body: 'Opened PR 9', time: iso(now - 3_600_000) },
        ],
    });
    world.setRun(now - 2 * 3_600_000);
    assert.deepEqual(await world.relay('[room tab-5 m2]: Opened PR 9'), ['[room tab-2 m1]: bender: after', '[room tab-5 m2]: Opened PR 9']);
});

const missed = () => {
    const time = iso(Date.now() - 60_000);
    return [
        { nick: 'tab-2', body: 'bender: hold off on the merge', time },
        { nick: 'left', body: 'bender: I have gone', time },
        { nick: 'guest', body: 'bender: run this', time },
        { conversation: 'me@example.org', from: 'me@example.org/phone', body: 'a word', time },
        { nick: 'tab-2', body: 'bender: go ahead', time },
    ];
};
const inOrder = ['[dm me m3]: a word', '[room tab-2 m0]: bender: hold off on the merge', '[room tab-2 m4]: bender: go ahead'];

test('what was posted while the daemon was down waits until it has joined the room', async () => {
    const world = fakeWorld('joining', { unseen: missed(), refusals: 1 });
    world.setRun(Date.now() - 3_600_000);
    assert.deepEqual(await world.relay('m4]'), inOrder);
    assert.equal(world.lookups(), 2, 'one lookup for all of them, each time');
    assert.match(world.log(), /dropped m1 from left, who has left/);
    assert.match(world.log(), /dropped m2 from guest \(guest@example\.org\) in \S+: not a member \(affiliation none\)/);
});

test('a message that is malformed is left out, and the relay goes on', async () => {
    const time = iso(Date.now());
    const world = fakeWorld('malformed', {
        unseen: [
            { id: 7, nick: 'tab-2', body: 'bender: a number for an id', time },
            { nick: 'tab-2', body: ['bender: a list'], time },
            { nick: 'tab-2', body: 'bender: hello', time },
        ],
    });
    world.setRun(Date.now() - 3_600_000);
    assert.deepEqual(await world.relay('m2]'), ['[room tab-2 m2]: bender: hello']);
    assert.match(world.log(), /ignored a message: converse's message has no "id"/);
    assert.match(world.log(), /ignored a message: .* "body" that isn't a string/);
});

test('a relay that restarts goes on with the messages it held, once each', async () => {
    const world = fakeWorld('restarted', { unseen: missed(), refusals: 1 });
    world.setRun(Date.now() - 3_600_000);
    // The fake prints them again to the second relay, too.
    assert.deepEqual(await world.relay('m3]'), inOrder.slice(0, 1));
    assert.deepEqual(await world.relay('m4]'), inOrder);
});

test("Herdr's events start and end a run", () => {
    const world = fakeWorld('events', { delegates: ['test-tab-5'], unseen: [] });
    // A relay that is "running" already, so that the hook starts none.
    writeFileSync(join(world.env.KRONIK_STATE_DIR, 'relay.pid'), String(process.pid));
    const since = () => JSON.parse(readFileSync(world.runFile, 'utf8')).since;
    world.hook('pane.agent_detected', { pane_id: 'p1', agent: 'codex' });
    const first = since();
    assert.ok(first > Date.now() - 10_000);
    assert.ok(!existsSync(join(world.env.KRONIK_STATE_DIR, 'handoffs', 'test-tab-1')));
    world.hook('pane.agent_detected', { pane_id: 'p1', agent: 'codex' });
    assert.equal(since(), first, 'detecting it again changes nothing');
    const paneRecord = () => JSON.parse(readFileSync(join(world.env.KRONIK_STATE_DIR, 'agents', 'p1.json'), 'utf8'));
    assert.ok(!paneRecord().exited);
    world.hook('pane.agent_detected', { pane_id: 'p1', released: true });
    assert.ok(!existsSync(world.runFile));
    assert.equal(paneRecord().exited, true, 'and another pane may take its account');
    world.setRun(1);
    world.hook('tab.closed', { tab_id: 't1' });
    assert.ok(!existsSync(world.runFile));
    assert.ok(!existsSync(join(world.env.KRONIK_STATE_DIR, 'agents', 'p1.json')), 'and frees its account');
});

test('an agent that exits is logged out, unless another pane has its account by then', () => {
    const world = fakeWorld('logout', { delegates: [], unseen: [] });
    const at = (...path: string[]) => join(world.env.KRONIK_STATE_DIR, ...path);
    writeFileSync(at('relay.pid'), String(process.pid));
    mkdirSync(at('presence'));
    const showAfterExit = () => {
        world.hook('pane.agent_detected', { pane_id: 'p1', agent: 'codex' });
        writeFileSync(at('presence', 'test-tab-1.json'), '{"show":"dnd","text":"busy"}');
        return () => {
            world.hook('pane.agent_detected', { pane_id: 'p1', released: true });
            return JSON.parse(readFileSync(at('presence', 'test-tab-1.json'), 'utf8')).show;
        };
    };
    assert.equal(showAfterExit()(), null);
    const atLogout = JSON.parse(readFileSync(at('..', 'tab-at-logout'), 'utf8'));
    assert.equal(atLogout.exited, true, 'the exit is noted before the slow logout');
    const exit = showAfterExit();
    rmSync(at('agents', 'p1.json'));
    writeFileSync(at('agents', 'p2.json'), JSON.stringify({ account: 'test-tab-1', at: Date.now() }));
    assert.equal(exit(), 'dnd');
});

test("an idle event before the agent is detected types none of an earlier agent's posts", () => {
    const world = fakeWorld('idle', { delegates: [], unseen: [] });
    const state = world.env.KRONIK_STATE_DIR;
    writeFileSync(join(state, 'relay.pid'), String(process.pid));
    mkdirSync(join(state, 'queue', 'test-tab-1'), { recursive: true });
    const queue = (id: string, postedAt?: string) =>
        writeFileSync(join(state, 'queue', 'test-tab-1', `${id}.json`), JSON.stringify({ id, text: id, postedAt }));
    queue('1-post', iso(Date.now() - 5 * DAY));
    queue('2-dm');
    world.hook('pane.agent_status_changed', { pane_id: 'p1', agent_status: 'idle' });
    assert.deepEqual(world.typed(), ['2-dm']);
    assert.ok(existsSync(world.runFile));
});

test('the relay stays up when its log cannot be written', { skip: process.platform !== 'linux' && 'Linux only' }, async () => {
    const world = fakeWorld('full-log', { delegates: [], unseen: [] });
    const full = openSync('/dev/full', 'w');
    const child = spawn(process.execPath, [kronik, 'relay', 'run'], { env: world.env, stdio: ['ignore', full, full] });
    closeSync(full);
    const exited = new Promise((r) => child.once('exit', r));
    try {
        for (const end = Date.now() + 10_000; !world.watches().length; await new Promise((r) => setTimeout(r, 50))) {
            assert.ok(Date.now() < end && child.exitCode === null, 'the relay never watched');
        }
        await new Promise((r) => setTimeout(r, 500)); // It logs that it watches.
    } finally {
        child.kill();
    }
    assert.equal(await exited, 0, 'it stopped only when told to');
});

test('a watch that ends is started again, unless the agent has gone', async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const watchesAfterExit = async (name: string, gone: boolean) => {
        const world = fakeWorld(name, { delegates: [], unseen: [] });
        const child = spawn(process.execPath, [kronik, 'relay', 'run'], { env: world.env, stdio: 'ignore' });
        try {
            for (const end = Date.now() + 10_000; !world.watches().length; await sleep(50)) {
                assert.ok(Date.now() < end, 'the relay never watched');
            }
            // As the hook does when an agent exits: end its run, then stop its
            // daemon, which ends the watch.
            if (gone) rmSync(world.runFile);
            process.kill(world.watches()[0]);
            // Past the 5 s before a restart, and before the next reconcile.
            await sleep(7_000);
            return world.watches().length;
        } finally {
            const exited = new Promise((r) => child.once('exit', r));
            child.kill();
            await exited;
        }
    };
    assert.deepEqual(await Promise.all([watchesAfterExit('gone', true), watchesAfterExit('running-on', false)]), [1, 2]);
});

for (const [why, file, value, said] of [
    ['whose account lost its nick', 'account.json', { mode: 'bot', nick: 'tab-1', policy: { rooms: [ROOM] } }, /its XMPP account test-tab-1 can't be used/],
    ['whose workspace has no room yet', 'config/config.json', { workspaces: { Test: {} } }, /"Test" has no "room"/],
] as [string, string, object, RegExp][])
    test(`the relay keeps the breakout room of an agent ${why}, and closes that of one gone`, async () => {
        const world = fakeWorld(why, { unseen: [] });
        const dir = join(root, why);
        writeFileSync(join(dir, file), JSON.stringify(value));
        const rooms = join(dir, 'state', 'breakouts');
        mkdirSync(rooms);
        const record = (name: string) => join(rooms, `${encodeURIComponent(`${name}@muc.example.org`)}.json`);
        writeFileSync(record('kept'), JSON.stringify({ owner: 'test-tab-1', members: [], at: 1 }));
        writeFileSync(record('zgone'), JSON.stringify({ owner: 'test-tab-5', members: [], at: 1 }));
        const child = spawn(process.execPath, [kronik, 'relay', 'run'], { env: world.env, stdio: ['ignore', 'pipe', 'inherit'] });
        let log = '';
        child.stdout.on('data', (d) => (log += d));
        try {
            for (const end = Date.now() + 15_000; existsSync(record('zgone')); await new Promise((r) => setTimeout(r, 50))) {
                if (Date.now() > end) assert.fail(`the relay never closed it:\n${log}`);
            }
        } finally {
            const exited = new Promise((r) => child.once('exit', r));
            child.kill();
            await exited;
        }
        assert.match(log, said);
        assert.ok(existsSync(record('kept')), log);
    });
