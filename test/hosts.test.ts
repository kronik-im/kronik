// The line between the hosts and the rest of Kronik, and what the rest does
// with a host that can't be reached, or that can't start an agent.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HostUnreachableError, type Host, type Seat } from '../dist/host.js';

const root = mkdtempSync(join(tmpdir(), 'kronik-hosts-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const state = join(root, 'state');
Object.assign(process.env, {
    KRONIK_STATE_DIR: state,
    KRONIK_CONFIG_DIR: join(root, 'config'),
    HERDR_BIN_PATH: join(root, 'herdr'),
    KRONIK_CONVERSE_BIN: join(root, 'converse'),
});
for (const name of ['KRONIK_SOCKET', 'CONVERSE_SOCKET', 'CONVERSE_ACCOUNT', 'HERDR_ENV', 'HERDR_PANE_ID']) delete process.env[name];

const src = fileURLToPath(new URL('../src/', import.meta.url));
const sources = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
/** The modules outside the Herdr host whose text matches. */
const outside = (pattern: RegExp) =>
    sources
        .filter((f) => !f.startsWith('herdr/'))
        .filter((f) => pattern.test(readFileSync(join(src, f), 'utf8')))
        .sort();

test('only what picks the host, and the command that Herdr runs, import from the Herdr host', () => {
    assert.ok(sources.includes('herdr/herdr.ts'));
    assert.deepEqual(outside(/(from|import)\s*\(?\s*['"][^'"]*herdr/), ['cli.ts', 'hosts.ts']);
    const from = (f: string) => [...readFileSync(join(src, f), 'utf8').matchAll(/from '([^']*herdr[^']*)'/g)].map((m) => m[1]);
    assert.deepEqual([from('cli.ts'), from('hosts.ts')], [['./herdr/hook.js'], ['./herdr/host.js']]);
});

test('nothing outside the Herdr host checks for Herdr', () => {
    assert.deepEqual(outside(/\bHERDR_(ENV|PANE_ID|TAB_ID|WORKSPACE_ID|BIN_PATH|PLUGIN\w*)\b(?! is unset)|\binHerdr\b/), []);
    assert.deepEqual(outside(/===? ?['"]herdr['"]/), []);
});

const {
    accountsOutOfReach,
    OutOfReachError,
    runningIn,
    assignAccount,
    assignRunning,
    seatsWithAccounts,
    pickAccount,
    hasAccount,
    holdAccount,
    GRACE_MS,
    NoAccountError,
} = await import('../dist/accounts.js');
const { writeState, recordFile, readRecords } = await import('../dist/config.js');
const { allRuns, beginRun, endRuns } = await import('../dist/runs.js');
const { allAgents } = await import('../dist/agents.js');
const { deliverIfIdle } = await import('../dist/delivery.js');
const { enqueue, pending } = await import('../dist/queue.js');
const { survey, useHosts } = await import('../dist/hosts.js');
const { handoff } = await import('../dist/handoff.js');
const { herdrHost } = await import('../dist/herdr/host.js');

const ROOM = 'test@muc.example.org';
const ws = { label: 'Test', room: ROOM, launcher: null, sandboxedMayDirectUnsandboxed: false };
const accounts = ['bender', 'gizmo'].map((name) => {
    const config = join(root, `${name}.json`);
    writeFileSync(config, JSON.stringify({ nick: name, mode: 'bot', policy: { rooms: [ROOM] } }));
    return { name, config, jid: `${name}@example.org` };
});
const pane = (n: number, agent: string | null = null) => ({ pane_id: `p${n}`, tab_id: `t${n}`, workspace_id: 'w1', agent });
const herdrHas = (panes: object[]) => {
    const answers = {
        'pane list': { panes },
        'workspace list': { workspaces: [{ workspace_id: 'w1', label: 'Test' }] },
        'pane process-info': { process_info: { shell_pid: 1, foreground_processes: [{ pid: 1 }] } },
    };
    const text = `#!/usr/bin/env node\nconst r = ${JSON.stringify(answers)}[process.argv.slice(2, 4).join(' ')];\nif (!r) process.exit(1);\nconsole.log(JSON.stringify({ result: r }));\n`;
    writeFileSync(process.env.HERDR_BIN_PATH!, text, { mode: 0o755 });
};
const LONG_AGO = 1;
writeFileSync(process.env.KRONIK_CONVERSE_BIN!, `#!/usr/bin/env node\nfor (const a of ${JSON.stringify(accounts)}) console.log(JSON.stringify(a));\n`, {
    mode: 0o755,
});
mkdirSync(process.env.KRONIK_CONFIG_DIR!);
const config = { workspaces: { Test: { room: ROOM } } };
writeFileSync(join(process.env.KRONIK_CONFIG_DIR!, 'config.json'), JSON.stringify(config));

/** A host in memory. What it is asked while it's in `down` can't be answered. */
function memoryHost(name: string, keys: string[]) {
    const down = new Set<'seats' | 'workspaces' | 'viewOf'>();
    const prompts: string[] = [];
    const notices: string[] = [];
    const answer = <T>(what: 'seats' | 'workspaces' | 'viewOf', value: T): T => {
        if (down.has(what)) throw new HostUnreachableError(`${name} is down`);
        return value;
    };
    const seats = keys.map((key): Seat => ({ host: name, key, view: `v-${key}`, area: name, agent: 'codex', state: 'idle', cwd: null }));
    const host: Host = {
        ...herdrHost,
        name,
        title: name,
        seat: (key) => seats.find((s) => s.key === key) ?? null,
        seats: () => answer('seats', { seats, complete: true }),
        busy: () => false,
        rootPid: () => null,
        notify: (_title, body) => void notices.push(body),
        workspacesOf: (_config, own) => answer('workspaces', new Map(own.map((s) => [s.key, 'Test']))),
        viewOf: ({ view }) => answer('viewOf', { id: view, title: view }),
        terminal: { screen: () => '', prompt: (_key, text) => void prompts.push(text) },
    };
    return { host, down, prompts, notices };
}

beforeEach(() => {
    useHosts(null);
    rmSync(state, { recursive: true, force: true });
    mkdirSync(state);
    herdrHas([pane(1), pane(2)]);
});

test('a record from before records named their host is of Herdr, and names it once it is written again', () => {
    writeState(recordFile('agents', 'p1'), { account: 'bender', at: LONG_AGO });
    writeState(recordFile('runs', 'bender'), { since: 5, pane: 'p1', tab: 't1' });
    assert.deepEqual(
        seatsWithAccounts('herdr').map(([key]) => key),
        ['p1'],
    );
    assert.deepEqual(allRuns(), [['bender', { since: 5, host: 'herdr', key: 'p1', view: 't1' }]]);
    assert.equal(pickAccount('p1', { ws, accounts }).account, 'bender');
    assert.ok(holdAccount('p1', 'bender'));
    assert.equal(readRecords<{ host?: string }>('agents')[0][1]?.host, 'herdr');
    // Its pane closed: freed as before.
    writeState(recordFile('agents', 'p9'), { account: 'gizmo', at: LONG_AGO });
    assert.deepEqual(pickAccount('p2', { ws, accounts }), { account: 'gizmo', from: 'p9' });
});

test('an agent is judged by its own host only: one in a host this Kronik cannot reach keeps its account and run', () => {
    // Of a later version, say. Herdr has no such seat, which means nothing.
    writeState(recordFile('agents', 'x1'), { account: 'bender', at: LONG_AGO, host: 'later' });
    writeState(recordFile('runs', 'bender'), { since: 5, pane: 'x1', tab: 'x', host: 'later' });
    assert.equal(assignAccount('p1', { host: 'herdr', ws, accounts }), 'gizmo');
    writeState(recordFile('agents', 'p1'), { account: 'gizmo', at: LONG_AGO, host: 'herdr' });
    // The one that is idle in Herdr goes, though it was used later.
    writeState(recordFile('agents', 'x1'), { account: 'bender', at: 0, host: 'later' });
    assert.deepEqual(pickAccount('p2', { ws, accounts }), { account: 'gizmo', from: 'p1' });
    herdrHas([pane(1, 'claude'), pane(2)]);
    // Not a NoAccountError, for which a new account would be made.
    assert.throws(() => pickAccount('p2', { ws, accounts }), /can't tell whether the agent that has the XMPP account bender still runs: .* "later"/);
    endRuns('herdr', () => false);
    assert.deepEqual(
        allRuns().map(([account]) => account),
        ['bender'],
    );
});

test('a host that cannot start an agent says what to do, and nothing is taken for it', async () => {
    const todo = 'Not started yet. Run this in a new tab: ...';
    const host: Host = { ...herdrHost, place: () => ({ todo }) };
    const asked = { config: { workspaces: { Test: { room: ROOM } } }, host, area: 'w1', ws, accounts, asker: null, cwd: root };
    for (const dryRun of [false, true])
        assert.deepEqual(await handoff({ ref: 'PR 2', worktree: false, dryRun }, asked), { tab: null, tabId: null, pane: null, nick: null, output: todo });
    assert.deepEqual(readRecords('agents'), []);
    assert.deepEqual(readRecords('runs'), []);
});

test('a host that is down, or goes down after it listed its seats, costs only its own agents', () => {
    for (const what of ['seats', 'workspaces'] as const) {
        const [a, b] = [memoryHost('a', ['a1']), memoryHost('b', ['b1'])];
        useHosts([a.host, b.host]);
        rmSync(join(state, 'agents'), { recursive: true, force: true });
        assert.deepEqual(assignRunning(), []);
        a.down.add(what);
        const now = survey();
        assert.deepEqual(
            allAgents({ now }).map((agent) => agent.seat.key),
            ['b1'],
            what,
        );
        assert.match(now.unreachable('a')?.message ?? '', /a is down/);
        assert.equal(now.unreachable('b'), null);
    }
});

test('an agent that gets no account, as a host is down, keeps no other from its own', () => {
    // Both accounts are of agents out of reach. b1 can't have one, and b2 has.
    const [a, b] = [memoryHost('a', ['a1']), memoryHost('b', ['b1', 'b2'])];
    useHosts([a.host, b.host]);
    writeState(recordFile('agents', 'a1'), { account: 'bender', at: LONG_AGO, host: 'a' });
    writeState(recordFile('agents', 'b2'), { account: 'gizmo', at: LONG_AGO, host: 'b' });
    a.down.add('seats');
    const refused = assignRunning();
    assert.deepEqual(
        refused.map((r) => [r.seat.key, /can't tell whether .* bender still runs: a is down/.test(r.error.message)]),
        [['b1', true]],
    );
    assert.deepEqual(
        allAgents().map((agent) => agent.seat.key),
        ['b2'],
    );
});

test('no post from before an agent started reaches it when its host fails to list the agents', () => {
    const { host, down, prompts } = memoryHost('a', ['a1']);
    useHosts([host]);
    writeState(recordFile('agents', 'a1'), { account: 'bender', at: LONG_AGO, host: 'a' });
    enqueue('bender', '1', 'for an earlier agent', { postedAt: '2020-01-01T00:00:00Z' });
    enqueue('bender', '2', 'a direct message');
    down.add('seats');
    assert.equal(deliverIfIdle('bender', host, 'a1'), 0);
    assert.deepEqual([prompts, pending('bender').length], [[], 2]);
    down.clear();
    assert.equal(deliverIfIdle('bender', host, 'a1'), 1);
    assert.deepEqual(prompts, ['a direct message']);
});

test('agents in one area of a host can be in different workspaces', () => {
    const { host } = memoryHost('a', ['a1', 'a2', 'a3']);
    const dirs = new Map([
        ['a1', 'Test'],
        ['a2', 'Other'],
    ]);
    useHosts([{ ...host, workspacesOf: () => dirs }]);
    const both = { workspaces: { Test: { room: ROOM }, Other: { room: 'other@muc.example.org' } } };
    assert.deepEqual(
        runningIn(both, survey()).map(({ seat, workspace }) => [seat.key, seat.area, workspace]),
        [
            ['a1', 'a', 'Test'],
            ['a2', 'a', 'Other'],
        ],
    );
});

test('a message held back from an agent that may not be sandboxed is told of through its own host', async () => {
    const [a, b] = [memoryHost('a', ['a1']), memoryHost('b', ['b1'])];
    useHosts([a.host, b.host]);
    writeState(recordFile('agents', 'b1'), { account: 'bender', at: LONG_AGO, host: 'b' });
    enqueue('bender', '1', 'do this', { unsafeFrom: 'gizmo' });
    enqueue('bender', '2', 'a word');
    assert.equal(deliverIfIdle('bender', b.host, 'b1'), 1);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([b.prompts, pending('bender').length], [['a word'], 0]);
    assert.match(b.notices.join('\n'), /^Kronik held back this message from bender, as gizmo may be sandboxed .*"do this"/);
    assert.deepEqual(a.notices, []);
});

test('an account is not known to be free, nor to be in use, when its host stops answering halfway', () => {
    const { host } = memoryHost('a', ['a1', 'a2', 'a3']);
    const busy = () => {
        throw new HostUnreachableError('a is down');
    };
    useHosts([{ ...host, busy, seats: () => ({ seats: host.seats().seats.map((s) => ({ ...s, agent: null })), complete: true }) }]);
    for (const [i, account] of ['bender', 'gizmo'].entries()) {
        writeState(recordFile('agents', `a${i + 1}`), { account, at: LONG_AGO, host: 'a' });
        beginRun(account, { host: 'a', key: `a${i + 1}`, view: 'v', since: LONG_AGO });
    }
    // Not a NoAccountError, for which another account would be made.
    assert.throws(() => pickAccount('a3', { ws, accounts }), OutOfReachError);
    assert.throws(() => pickAccount('a3', { ws, accounts, only: 'bender' }), OutOfReachError);
});

test('an agent that exited before its host went out of reach is not taken to run on', () => {
    const { host, down } = memoryHost('a', ['a1', 'a2']);
    useHosts([host]);
    writeState(recordFile('agents', 'a1'), { account: 'bender', at: LONG_AGO, host: 'a' });
    writeState(recordFile('agents', 'a2'), { account: 'gizmo', at: LONG_AGO, exited: true, host: 'a' });
    down.add('seats');
    assert.deepEqual(accountsOutOfReach(survey()), ['bender']);
    // One that the user started there by hand since.
    beginRun('gizmo', { host: 'a', key: 'a2', view: 'v' });
    assert.deepEqual(accountsOutOfReach(survey()), ['bender', 'gizmo']);
});

test('an agent whose seat has another key by now still gets its messages', () => {
    const { host, prompts } = memoryHost('a', ['new']);
    useHosts([{ ...host, seat: () => host.seat('new') }]);
    writeState(recordFile('agents', 'old'), { account: 'bender', at: LONG_AGO, host: 'a' });
    beginRun('bender', { host: 'a', key: 'old', view: 'v', since: LONG_AGO });
    enqueue('bender', '1', 'a direct message');
    assert.equal(deliverIfIdle('bender', { ...host, seat: () => host.seat('new') }, 'old'), 1);
    assert.deepEqual(prompts, ['a direct message']);
});

test('no account is free as an agent just started, also when its tab closed since', () => {
    const { host, down } = memoryHost('a', ['a1', 'a2', 'a3']);
    useHosts([{ ...host, seats: () => ({ seats: host.seats().seats.map((s) => ({ ...s, agent: null })), complete: true }) }]);
    const now = Date.now() + GRACE_MS / 2;
    for (const key of ['a1', 'a2']) assignAccount(key, { host: 'a', ws, accounts });
    assert.throws(() => pickAccount('a3', { ws, accounts, now }), { constructor: NoAccountError, message: /just started in "v-a1"/ });
    down.add('viewOf');
    assert.throws(() => pickAccount('a3', { ws, accounts, now }), { constructor: NoAccountError, message: /just started in a new tab/ });
});

test('an agent whose account lost its nick is refused when its host goes down, and stops no other', () => {
    const { host } = memoryHost('a', ['a1', 'a2']);
    let asked = 0;
    // Up for the first survey, and down for that of the check.
    const seats = () => {
        if (asked++) throw new HostUnreachableError('a is down');
        return host.seats();
    };
    useHosts([{ ...host, seats }]);
    const nickless = { name: 'nobody', config: join(root, 'nobody.json'), jid: 'nobody@example.org' };
    writeFileSync(nickless.config, JSON.stringify({ mode: 'bot', policy: { rooms: [ROOM] } }));
    writeState(recordFile('agents', 'a1'), { account: 'nobody', at: LONG_AGO, host: 'a' });
    assert.deepEqual(
        assignRunning({ config, accounts: [...accounts, nickless] }).map((r) => [r.seat.key, r.account]),
        [['a1', 'nobody']],
    );
    assert.ok(hasAccount('a2'));
});
