// Accounts made when none is free, by commands run against a stand-in converse,
// whose server is a file, and a stand-in Herdr.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'kronik-new-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const kronik = new URL('../bin/kronik.js', import.meta.url).pathname;
const ROOM = 'test@conference.example.org';
// Those of Kronik's names that are given out first.
const NAMES = ['bender', 'gizmo', 'einstein'];
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const write = (file: string, value: unknown) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
};

// Registered accounts are files in server/, the room's members in members/,
// approvals in approved/, and passwords in keys/. fail.json: what goes wrong,
// { command: exit code }, and `refused` and `banned`, lists of accounts.
const CONVERSE = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const home = process.env.HOME, dir = home + '/.config/converse/accounts';
const argv = process.argv.slice(2), at = argv.indexOf('--account'), as = argv[at + 1], line = argv.join(' ');
fs.appendFileSync(home + '/calls', line + '\\n');
const out = (x) => console.log(JSON.stringify(x));
const put = (d, name) => { fs.mkdirSync(home + '/' + d, { recursive: true }); fs.writeFileSync(home + '/' + d + '/' + name, ''); };
const has = (d, name) => fs.existsSync(home + '/' + d + '/' + name);
const jidOf = (name) => { try { return JSON.parse(fs.readFileSync(path.join(dir, name + '.json'))).jid; } catch { return null; } };
const die = (code, why, condition) => { if (condition) out({ error: { condition } }); console.error('converse: ' + why); process.exit(code); };
const fail = JSON.parse(fs.readFileSync(home + '/fail.json'));
const run = () => {
    if (line === 'accounts --json') for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) out({ name: f.slice(0, -5), config: path.join(dir, f), jid: jidOf(f.slice(0, -5)), default: false });
    else if (line.startsWith('daemon start') && fail.refused?.includes(as)) out({ connected: false, authenticated: false });
    else if (line.startsWith('daemon start')) { if (!has('server', jidOf(as))) die(7, 'login refused'); out({ connected: true, authenticated: true }); }
    else if (line.startsWith('daemon stop')) { if (!has('state/unfinished', as + '.json')) put('stopped-in-use', as); }
    else if (line.startsWith('invites create')) { if (has('server', argv[2] + '@example.org')) die(1, 'User already exists'); if (has('reserved', argv[2])) die(1, 'Username is reserved'); put('reserved', argv[2]); out({ token: 'T-' + argv[2] }); }
    else if (line.startsWith('accounts register')) {
        const jid = jidOf(as);
        if (argv[argv.indexOf('--token') + 1] !== 'T-' + jid.split('@')[0]) die(12, 'bad token', 'invalid-token');
        put('keys', jid);
        if (has('server', jid)) die(11, 'exists', 'conflict');
        put('server', jid); out({ jid });
    } else if (line.startsWith('rooms config set')) { const asked = JSON.parse(fs.readFileSync(0)).affiliations.member; for (const j of asked) put('members', j); out({ changes: [], kept: fail.banned ? asked.map((jid) => ({ jid, affiliation: 'outcast' })) : [] }); }
    else if (line.startsWith('contacts add')) put('approved', jidOf(as) + ' ' + argv[2]);
};
for (const [cmd, code] of Object.entries(fail)) if (line.startsWith(cmd)) { if (code < 0) run(); die(Math.abs(code), 'injected'); }
setTimeout(run, line.startsWith('invites') ? 150 : 0);
`;
// converse's client module, whose requests the stand-in command answers.
const CLIENT = `import { spawnSync } from 'node:child_process';
export const loadConfig = () => ({});
export const connect = async ({ access, env }) => ({
    async request(method, { jid }) {
        if (access !== 'full' || method !== 'contacts.add') throw new Error('restricted');
        const r = spawnSync('converse', ['contacts', 'add', jid, '--approve', '--account', env.CONVERSE_ACCOUNT], { env, encoding: 'utf8' });
        if (r.status) throw new Error(r.stderr);
    },
    close() {},
});
`;
const HERDR = `#!${process.execPath}
const fs = require('fs'); const f = process.env.HOME + '/world.json';
const w = JSON.parse(fs.readFileSync(f)); const [noun, verb, id, arg] = process.argv.slice(2); let r = {};
const save = () => fs.writeFileSync(f, JSON.stringify(w));
if (verb === 'list') r = { [noun + 's']: w[noun + 's'] };
else if (verb === 'get') r = { [noun]: w[noun + 's'].find((x) => x[noun + '_id'] === id) };
else if (verb === 'create') {
    const tab = { tab_id: 'w1:new', workspace_id: 'w1', label: 'new' }, pane = { pane_id: 'w1:newp', tab_id: 'w1:new', workspace_id: 'w1', agent: null };
    w.tabs.push(tab); w.panes.push(pane); save(); r = { tab, root_pane: pane };
} else if (verb === 'run') { w.panes.find((p) => p.pane_id === id).agent = 'claude'; w.ran = process.argv.slice(5).join(' '); save(); }
else if (verb === 'process-info') r = { process_info: { shell_pid: 1, foreground_processes: [{ pid: w.panes.find((p) => p.pane_id === arg)?.agent ? 2 : 1 }] } };
console.log(JSON.stringify({ result: r }));
`;

/** A home whose workspace has an account for each of `agents`: its agent's state in Herdr, or null for a free account. */
function newHome({
    agents = ['claude'],
    entry = {},
    me = {},
}: { agents?: (string | null)[]; entry?: object; me?: { jid?: string; [key: string]: unknown } } = {}) {
    const home = mkdtempSync(join(root, 'home-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    const script = (name: string, body: string) => {
        writeFileSync(join(bin, name), body);
        chmodSync(join(bin, name), 0o755);
    };
    script('converse', CONVERSE);
    const module = join(home, 'node_modules/@converse/daemon');
    write(join(module, 'package.json'), { type: 'module', exports: { './client': './client.js' } });
    writeFileSync(join(module, 'client.js'), CLIENT);
    script('herdr', HERDR);
    for (const tool of ['secret-tool', 'security']) script(tool, `#!/bin/sh\n[ -e "${home}/keys/$5" ] && echo hunter2\n`);
    script('launched', '#!/bin/sh\n');
    const account = (name: string) => join(home, '.config/converse/accounts', `${name}.json`);
    write(account('me'), { jid: 'me@example.org', mode: 'as_user', websocket_url: 'wss://example.org/ws', ...me });
    write(join(home, 'server/me@example.org'), '');
    write(join(home, 'server', me.jid ?? 'me@example.org'), '');
    write(join(home, 'fail.json'), {});
    writeFileSync(join(home, 'calls'), '');
    write(join(home, '.config/kronik/config.json'), { workspaces: { Test: { room: ROOM, launcher: join(bin, 'launched'), ...entry } } });
    const world = { workspaces: [{ workspace_id: 'w1', label: 'Test' }], tabs: [] as object[], panes: [] as object[], busy: [] };
    const addPane = (n: number, agent: string | null) => {
        world.tabs.push({ tab_id: `w1:t${n}`, workspace_id: 'w1', label: 'x' });
        world.panes.push({ pane_id: `w1:p${n}`, tab_id: `w1:t${n}`, workspace_id: 'w1', agent });
    };
    agents.forEach((agent, i) => {
        const name = `${NAMES[i]}`;
        write(account(name), {
            jid: `${name}@example.org`,
            owner: 'me@example.org',
            websocket_url: 'wss://example.org/ws',
            mode: 'bot',
            nick: NAMES[i],
            policy: { rooms: [ROOM, 'test-*@conference.example.org'], presence: true },
        });
        write(join(home, `server/${name}@example.org`), '');
        write(join(home, `keys/${name}@example.org`), '');
        if (!agent) return;
        addPane(i + 1, agent === 'idle' ? null : agent);
        write(join(home, `state/agents/${encodeURIComponent(`w1:p${i + 1}`)}.json`), { account: name, at: 1, ...(agent === 'idle' && { exited: true }) });
    });
    for (const n of [8, 9]) addPane(n, null);
    write(join(home, 'world.json'), world);
    const env = {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: home,
        HERDR_BIN_PATH: join(bin, 'herdr'),
        HERDR_ENV: '1',
        HERDR_WORKSPACE_ID: 'w1',
        KRONIK_STATE_DIR: join(home, 'state'),
        KRONIK_RUNTIME_DIR: join(home, 'run'),
        KRONIK_SANDBOX_SCRIPT: join(bin, 'launched'),
    };
    const spawned = (cmd: string, args: string[], opts: SpawnOptionsWithoutStdio) =>
        new Promise<{ stdout: string; stderr: string; status: number | null }>((resolve) => {
            const child = spawn(cmd, args, opts);
            const r = { stdout: '', stderr: '' };
            for (const s of ['stdout', 'stderr'] as const) child[s].on('data', (d) => (r[s] += d));
            child.on('close', (status) => resolve({ ...r, status }));
        });
    const run = (args: string[], more = {}) => spawned(process.execPath, [kronik, ...args], { cwd: home, env: { ...env, ...more } });
    return {
        home,
        account,
        run,
        /** `kronik sandbox claude` in pane 8 or 9, with the account its agent got. */
        sandbox: async (n = 8, more = {}) => {
            const r = await run(['sandbox', 'claude'], { HERDR_PANE_ID: `w1:p${n}`, ...more });
            const record = join(home, `state/agents/${encodeURIComponent(`w1:p${n}`)}.json`);
            return { ...r, account: existsSync(record) ? read(record).account : null };
        },
        handoff: (...args: string[]) => run(['handoff', '--no-worktree', '--note', 'go', ...args], { HERDR_PANE_ID: 'w1:p1' }),
        /** A module's code, run with new-accounts.js as `m`. Prints what it returns. */
        script: async (code: string) => {
            const url = (f: string) => JSON.stringify(new URL(`../dist/${f}.js`, import.meta.url));
            const js = `import * as m from ${url('new-accounts')}; import { NoAccountError } from ${url('accounts')}; import { loadConfig } from ${url('config')}; import { listAccounts } from ${url('converse')};
                console.log(JSON.stringify(await (async () => { ${code} })() ?? null));`;
            const r = await spawned(process.execPath, ['--input-type=module', '-e', js], { cwd: home, env });
            assert.equal(r.status, 0, r.stderr);
            return JSON.parse(r.stdout);
        },
        fail: (what: unknown) => write(join(home, 'fail.json'), what),
        calls: () =>
            readFileSync(join(home, 'calls'), 'utf8')
                .split('\n')
                .filter((l) => l && l !== 'accounts --json'),
        has: (dir: string, name: string) => existsSync(join(home, dir, name)),
        accounts: () => readdirSync(join(home, '.config/converse/accounts')).filter((f) => f !== 'me.json'),
        unfinished: () => (existsSync(join(home, 'state/unfinished')) ? readdirSync(join(home, 'state/unfinished')) : []),
    };
}
const finished = (h: ReturnType<typeof newHome>, n: number) => {
    const jid = `${NAMES[n - 1]}@example.org`;
    for (const [dir, name] of [
        ['server', jid],
        ['keys', jid],
        ['members', jid],
        ['approved', `${jid} me@example.org`],
    ])
        assert.ok(h.has(dir, name), `${dir}/${name}`);
    assert.deepEqual(h.unfinished(), []);
};

test('with every account in use, kronik sandbox starts an agent with a new one', async () => {
    const h = newHome();
    const r = await h.sandbox();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.account, 'gizmo', r.stderr);
    finished(h, 2);
    const own = read(h.account('gizmo'));
    assert.deepEqual(own, {
        jid: 'gizmo@example.org',
        owner: 'me@example.org',
        websocket_url: 'wss://example.org/ws',
        mode: 'bot',
        nick: 'gizmo',
        rooms: { [ROOM]: {} },
        policy: { rooms: [ROOM, 'test-*@conference.example.org'], presence: true },
    });
});

test('and so does kronik handoff; a dry run makes none', async () => {
    const h = newHome();
    const dry = await h.handoff('--dry-run');
    assert.equal(dry.status, 3);
    assert.match(dry.stderr, /this would first make gizmo/);
    assert.equal(h.accounts().length, 1);
    const r = await h.handoff();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /as gizmo/);
    finished(h, 2);
    assert.match(read(join(h.home, 'world.json')).ran, /CONVERSE_ACCOUNT=gizmo/);
});

test('with a free or idle account, none is made, and no server is asked', async () => {
    for (const second of [null, 'idle']) {
        const h = newHome({ agents: ['claude', second] });
        const r = await h.sandbox();
        assert.equal(r.account, 'gizmo', r.stderr);
        assert.equal(h.accounts().length, 2);
        assert.deepEqual(
            h.calls().filter((c) => /^(invites|accounts register|rooms|contacts)/.test(c)),
            [],
        );
    }
});

test('two agents started at the same moment get different accounts and names', async () => {
    const h = newHome();
    const got = await Promise.all([h.sandbox(8), h.sandbox(9)]);
    assert.deepEqual(got.map((r) => r.account).sort(), ['einstein', 'gizmo'], got.map((r) => r.stderr).join());
    assert.notEqual(read(h.account('gizmo')).nick, read(h.account('einstein')).nick);
    finished(h, 3);
});

test('outside Herdr too, and Herdr is asked nothing', async () => {
    const h = newHome();
    const config = join(h.home, '.config/kronik/config.json');
    write(config, { workspaces: { Test: { ...read(config).workspaces.Test, dirs: [h.home] } } });
    // Running agents, so that neither account is free again before the other is chosen.
    writeFileSync(join(h.home, 'bin/launched'), '#!/bin/sh\nsleep 3\n');
    writeFileSync(join(h.home, 'bin/herdr'), `#!/bin/sh\necho "$*" >> ${h.home}/herdr-calls\nexit 1\n`);
    const got = await Promise.all([1, 2].map(() => h.run(['sandbox', 'claude'], { HERDR_ENV: '', HERDR_WORKSPACE_ID: '' })));
    assert.deepEqual(
        got.map((r) => r.status),
        [0, 0],
        got.map((r) => r.stderr).join(),
    );
    const records = readdirSync(join(h.home, 'state/agents')).map((f) => read(join(h.home, 'state/agents', f)).account);
    assert.deepEqual(records.sort(), NAMES.toSorted());
    finished(h, 3);
    assert.ok(!h.has('', 'herdr-calls'), 'herdr was called');
});

test('at max_agents the refusal names the setting', async () => {
    const h = newHome({ agents: ['claude', 'claude'], entry: { max_agents: 2 } });
    const r = await h.handoff();
    assert.equal(r.status, 3);
    assert.match(r.stderr, /has 2 accounts and its "max_agents" is 2.*raise "max_agents"/);
    assert.equal(h.accounts().length, 2);
});

test('after a failure at any step, also just after it was done, no agent gets the account and the next try finishes it', async () => {
    const steps = ['invites create', 'accounts register', 'rooms config set', 'contacts add', 'daemon start --json --account gizmo'];
    const failsAt = async (step: string) => {
        const registering = /^(invites|accounts)/.test(step);
        // Before the step takes effect, and after.
        for (const code of [1, -1]) {
            const h = newHome({ entry: { max_agents: 2 } }); // Or the next try makes another, after some.
            h.fail({ [step]: code });
            const r = await h.sandbox();
            assert.equal(r.status, 3, step);
            assert.match(r.stderr, /couldn't make another: gizmo: .*injected/s, step);
            // Advice only for what is still to do.
            assert.equal(/converse accounts register --account gizmo/.test(r.stderr), registering, r.stderr);
            assert.deepEqual(h.unfinished(), ['gizmo.json']);
            // Not even one that asks no server.
            const bare = await h.sandbox(8, { CONVERSE_SOCKET: '/x' });
            assert.notEqual(bare.status, 0);
            assert.equal(bare.account, null);
            h.fail({});
            if (code < 0 && step === 'invites create') {
                assert.match((await h.sandbox()).stderr, /still valid, until the server lets it expire/);
                rmSync(join(h.home, 'reserved/gizmo'));
            }
            const again = await h.sandbox();
            assert.equal(again.account, 'gizmo', `${step}: ${again.stderr}`);
            assert.equal(h.accounts().length, 2);
            finished(h, 2);
        }
    };
    await Promise.all(steps.map(failsAt));
});

test('an invite that expired since the last try is asked for again', async () => {
    const h = newHome({ agents: ['claude', null] });
    write(join(h.home, 'state/unfinished/gizmo.json'), { at: 1, token: 'old' });
    rmSync(join(h.home, 'server/gizmo@example.org'));
    const r = await h.sandbox();
    assert.equal(r.account, 'gizmo', r.stderr);
    finished(h, 2);
});

test('an account on the server whose password is not here is named, and given to no agent', async () => {
    const h = newHome({ agents: ['claude', null] });
    write(join(h.home, 'state/unfinished/gizmo.json'), { at: 1 });
    rmSync(join(h.home, 'keys/gizmo@example.org'));
    const r = await h.sandbox();
    assert.match(r.stderr, /has that account already, and Kronik can't log in to it/);
    assert.equal(r.account, null);
    // The next try isn't held up by it.
    const next = await h.sandbox();
    assert.equal(next.account, 'einstein', next.stderr);
    assert.deepEqual(h.unfinished(), ['gizmo.json']);
});

test('an account the user registered by hand is finished without an invite', async () => {
    const h = newHome();
    h.fail({ 'invites create': 10 });
    await h.sandbox();
    write(join(h.home, 'server/gizmo@example.org'), '');
    write(join(h.home, 'keys/gizmo@example.org'), '');
    const r = await h.sandbox();
    assert.equal(r.account, 'gizmo', r.stderr);
    finished(h, 2);
});

test('an account left by a process that died is taken up again', async () => {
    const h = newHome({ agents: ['claude', null] });
    write(join(h.home, 'state/unfinished/gizmo.json'), { pid: 2 ** 22 + 1, at: Date.now(), registered: true });
    const r = await h.sandbox();
    assert.equal(r.account, 'gizmo', r.stderr);
    finished(h, 2);
    assert.deepEqual(
        h.calls().filter((c) => /^(invites|accounts register)/.test(c)),
        [],
    );
});

test("an invite account on the agents' server, when the room's owner is elsewhere", async () => {
    const h = newHome({ me: { jid: 'me@home.example' }, entry: { owner_account: 'me' } });
    const r = await h.sandbox();
    assert.equal(r.status, 3);
    assert.match(r.stderr, /set "invite_account" of "Test"/);
    assert.deepEqual([h.accounts().length, h.unfinished()], [1, []]);
    write(h.account('there'), { jid: 'there@example.org', mode: 'as_user' });
    write(join(h.home, 'server/there@example.org'), '');
    const config = join(h.home, '.config/kronik/config.json');
    const c = read(config);
    c.workspaces.Test.invite_account = 'there';
    write(config, c);
    const again = await h.sandbox();
    assert.equal(again.account, 'gizmo', again.stderr);
    assert.ok(h.calls().includes('invites create gizmo --json --account there'));
    assert.ok(h.calls().some((l) => /^rooms config set .* --account me$/.test(l)));
});

test('nothing in a sandbox makes an account, and an old converse is named', async () => {
    const h = newHome();
    const r = await h.sandbox(8, { KRONIK_SOCKET: '/x' });
    assert.equal(r.status, 3);
    assert.match(r.stderr, /each of the 1 XMPP accounts of "Test" has a running agent/);
    assert.equal(h.accounts().length, 1);
    writeFileSync(join(h.home, 'bin/converse'), CONVERSE.replace("'injected'", `'unknown command "invites"'`));
    h.fail({ 'invites create': 1 });
    assert.match((await h.sandbox()).stderr, /too old to ask for invites; update it/);
});

test('kronik setup goes on past an account that is stuck, and stops at a failure of the server', async () => {
    const h = newHome({ agents: ['claude', null, null] });
    const mark = (n: number) => write(join(h.home, `state/unfinished/${NAMES[n - 1]}.json`), { at: n });
    mark(2);
    mark(3);
    const finish = () => h.script("return m.finishAccounts(['gizmo', 'einstein'], { owner: 'me', inviter: 'me' });");
    rmSync(join(h.home, 'keys/gizmo@example.org'));
    const r = await finish();
    assert.deepEqual([r.done, r.left, r.errors.length], [['einstein'], ['gizmo'], 1]);
    h.fail({ 'rooms config set': 1 });
    mark(3);
    write(join(h.home, 'keys/gizmo@example.org'), '');
    const refused = await finish();
    assert.deepEqual([refused.done, refused.left, refused.errors.length], [[], ['gizmo', 'einstein'], 1]);
});

test('kronik setup leaves an account that an agent took meanwhile, and stops a daemon only while no agent can have it', async () => {
    const h = newHome({ agents: ['claude', null] });
    const makers = "{ owner: 'me', inviter: 'me' }";
    assert.deepEqual(await h.script(`return m.finishAccounts(['bender'], ${makers});`), { done: [], left: [], errors: [] });
    assert.deepEqual([h.calls(), h.unfinished()], [[], []]);
    // Another process made it after setup looked.
    await h.script(
        `m.markUnfinished([{ name: 'gizmo', file: ${JSON.stringify(h.account('gizmo'))} }, { name: 'einstein', file: ${JSON.stringify(h.account('einstein'))} }]);`,
    );
    assert.deepEqual(h.unfinished(), ['einstein.json']);
    write(join(h.home, 'state/unfinished/gizmo.json'), { at: 1 });
    const r = await h.script(`return m.finishAccounts(['gizmo'], ${makers});`);
    assert.deepEqual(r.done, ['gizmo']);
    assert.ok(h.calls().includes('daemon stop --account gizmo'));
    assert.equal(h.has('stopped-in-use', 'gizmo'), false);
});

test("a new account that the agent doesn't get after all is logged out", async () => {
    const h = newHome();
    const got = await h.script(`
        let n = 0;
        const assign = () => { if (n++ < 1) throw new NoAccountError('none'); return { account: 'bender' }; };
        const ws = { label: 'Test', room: '${ROOM}' };
        return (await m.withAccount(assign, { config: loadConfig(), ws, accounts: listAccounts() })).result;`);
    assert.equal(got.account, 'bender');
    finished(h, 2);
    assert.equal(h.calls().at(-1), 'daemon stop --account gizmo');
    assert.equal(h.has('stopped-in-use', 'gizmo'), false);
});

test('with a converse that is a wrapper, nothing is registered, and the way out is named', async () => {
    const h = newHome();
    const real = join(h.home, 'bin/converse');
    const wrapper = join(mkdtempSync(join(root, 'wrapper-')), 'converse');
    writeFileSync(wrapper, `#!/bin/sh\nexec "${real}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    const r = await h.sandbox(8, { KRONIK_CONVERSE_BIN: wrapper });
    assert.equal(r.status, 3);
    assert.match(r.stderr, /may be a wrapper; set KRONIK_CONVERSE_BIN/);
    assert.deepEqual([h.accounts().length, h.unfinished(), h.calls()], [1, [], []]);
    assert.equal((await h.sandbox(8, { KRONIK_CONVERSE_BIN: real })).account, 'gizmo');
});

test('the agent starts once the relay listens for its account', async () => {
    const h = newHome();
    write(join(h.home, 'state/relay.pid'), process.pid);
    const sock = join(h.home, 'run/gizmo/sock');
    let ended = false;
    const started = h.sandbox().then((r) => ((ended = true), r));
    while (h.unfinished().length || !h.has('approved', 'gizmo@example.org me@example.org')) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(ended, false);
    write(sock, '');
    const r = await started;
    assert.equal(r.account, 'gizmo', r.stderr);
});

test("a dry run doesn't promise an account to an agent that has only a socket", async () => {
    const h = newHome();
    const r = await h.run(['handoff', '--no-worktree', '--note', 'go', '--dry-run'], { HERDR_PANE_ID: 'w1:p1', CONVERSE_SOCKET: '/x' });
    assert.equal(r.status, 3);
    assert.doesNotMatch(r.stderr, /would first make/);
});

test('what is wrong with one account alone has the next try make another; a failure of the server does not', async () => {
    const tryIt = async (fail: object, name: string) => {
        const h = newHome();
        h.fail(fail);
        // Its clock runs fast, not to wait for the login.
        const r = await h.script(`
            const [real, now] = [setTimeout, Date.now], t0 = now();
            globalThis.setTimeout = (f, ms, ...a) => real(f, ms / 50, ...a);
            Date.now = () => t0 + (now() - t0) * 50;
            const ws = { label: 'Test', room: '${ROOM}' };
            const assign = () => { throw new NoAccountError('none'); };
            return m.withAccount(assign, { config: loadConfig(), ws, accounts: listAccounts() }).then(() => null, (e) => e.message);`);
        const mark = read(join(h.home, 'state/unfinished/gizmo.json'));
        assert.equal(h.has('stopped-in-use', 'gizmo'), false);
        h.fail({});
        assert.equal((await h.sandbox()).account, name, JSON.stringify([fail, r, mark]));
        return { h, mark, r };
    };
    const [refused, banned, noDaemon, down] = await Promise.all([
        tryIt({ refused: ['gizmo'] }, 'einstein'),
        tryIt({ banned: ['gizmo'] }, 'einstein'),
        tryIt({ 'daemon start --json --account gizmo': 7 }, 'gizmo'),
        tryIt({ refused: ['gizmo', 'me'] }, 'gizmo'),
    ]);
    assert.match(refused.r, /can't log in/);
    assert.match(banned.r, /banned there; lift that with: .*--unban gizmo@example\.org --account me/);
    assert.deepEqual(
        [refused, banned, noDaemon, down].map(({ mark }) => mark.stuck),
        [true, true, undefined, undefined],
    );
    assert.deepEqual(
        [refused, banned].map(({ mark }) => [mark.registered, mark.token]),
        [
            [true, undefined],
            [true, undefined],
        ],
    );
    for (const { h } of [refused, noDaemon]) assert.ok(h.calls().includes('daemon stop --account gizmo'));
});

test('an account whose ban was lifted is no longer stuck, whatever fails next', async () => {
    const h = newHome({ agents: ['claude', null], entry: { max_agents: 2 } });
    const mark = join(h.home, 'state/unfinished/gizmo.json');
    write(mark, { at: 1, registered: true, stuck: true });
    h.fail({ 'contacts add': 1 });
    assert.match((await h.sandbox()).stderr, /couldn't approve/);
    assert.equal(read(mark).stuck, undefined);
});

test('a reserved name is tried again once its invite has expired', async () => {
    const h = newHome();
    write(join(h.home, 'reserved/gizmo'), '');
    assert.match((await h.sandbox()).stderr, /Username is reserved/);
    const file = join(h.home, 'state/unfinished/gizmo.json');
    const mark = read(file);
    assert.ok(mark.stuck > Date.now() + 9 * 60_000);
    assert.equal((await h.sandbox()).account, 'einstein');
    write(file, { ...mark, stuck: Date.now() - 1 });
    rmSync(join(h.home, 'reserved/gizmo'));
    assert.equal((await h.sandbox(9)).account, 'gizmo');
});

test('at max_agents the stuck accounts take turns, and an unreadable mark stops nothing', async () => {
    const h = newHome({ agents: ['claude', null, null], entry: { max_agents: 3 } });
    const mark = (n: number) => join(h.home, `state/unfinished/${NAMES[n - 1]}.json`);
    write(mark(2), { at: 1, stuck: true });
    write(mark(3), { at: 2, stuck: true });
    rmSync(join(h.home, 'keys/gizmo@example.org'));
    assert.match((await h.sandbox()).stderr, /gizmo: .*has that account already/);
    assert.equal((await h.sandbox()).account, 'einstein');
    write(join(h.home, 'keys/gizmo@example.org'), '');
    writeFileSync(mark(2), '');
    const r = await h.sandbox(9);
    assert.equal(r.account, 'gizmo', r.stderr);
});

test("accounts from before they had the agents' names are used, and count towards max_agents", async () => {
    const h = newHome({ agents: [], entry: { max_agents: 2 } });
    write(h.account('test-tab-1'), {
        jid: 'test-tab-1@example.org',
        owner: 'me@example.org',
        mode: 'bot',
        nick: 'gizmo',
        policy: { rooms: [ROOM], presence: true },
    });
    write(join(h.home, 'server/test-tab-1@example.org'), '');
    assert.equal((await h.sandbox(8)).account, 'test-tab-1');
    const config = join(h.home, 'world.json');
    const world = read(config);
    world.panes.find((p: { pane_id: string }) => p.pane_id === 'w1:p8').agent = 'claude';
    write(config, world);
    const r = await h.sandbox(9);
    assert.equal(r.account, 'bender', r.stderr);
    assert.deepEqual(h.accounts(), ['bender.json', 'test-tab-1.json']);
});

test("a handoff passes over a pane whose account's config can't be read", async () => {
    for (const broken of [false, true]) {
        const h = newHome({ agents: ['claude', 'idle', null] });
        write(join(h.home, `state/vacated/${encodeURIComponent('w1:p2')}.json`), { label: 'x' });
        if (broken) writeFileSync(h.account('gizmo'), '{');
        const r = await h.handoff();
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, broken ? /pane w1:newp, as einstein/ : /pane w1:p2, as gizmo/);
    }
});

// Node as on a system where the sandbox doesn't run, whatever this one is.
const onMac = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'darwin' })")}` };

test('on macOS, kronik sandbox says that it is Linux only, and changes nothing', async () => {
    for (const env of [{}, { SANDBOX_BACKEND: 'bwrap' }]) {
        const h = newHome({ agents: [null] });
        const files = () => readdirSync(h.home, { recursive: true }).sort();
        const before = files();
        const r = await h.sandbox(8, { ...onMac, KRONIK_SANDBOX_SCRIPT: '', ...env });
        assert.equal(r.status, 1);
        assert.match(r.stderr, /^kronik: Kronik's sandbox runs only on Linux so far\. Start claude without it/);
        assert.equal(r.account, null);
        assert.deepEqual(files(), before);
        assert.deepEqual(h.calls(), []);
    }
});

test('on macOS, setup adds no sandbox block, and a handoff starts the agent without the sandbox', async () => {
    const h = newHome({ agents: ['claude', null], entry: { launcher: undefined } });
    const config = join(h.home, '.config/kronik/config.json');
    const before = read(config);
    // Without a Herdr, so that it doesn't wait for a new tab.
    const setup = () => h.run(['setup', 'Test'], { ...onMac, HERDR_BIN_PATH: '/nonexistent' });
    const r = await setup();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /runs only on Linux so far, so the handed off agents of "Test" start without one/);
    assert.deepEqual(read(config), before);
    const started = await h.run(['handoff', '--no-worktree', '--note', 'go'], { ...onMac, HERDR_PANE_ID: 'w1:p1' });
    assert.equal(started.status, 0, started.stderr);
    const { ran } = read(join(h.home, 'world.json'));
    assert.match(ran, /^env CONVERSE_ACCOUNT=gizmo .* claude -- /);
    assert.doesNotMatch(ran, /kronik\.js|KRONIK_SOCKET/);
    // A block that is there, of the user's or from a Linux system, stays, and is named as what stops handoffs.
    write(config, { ...before, sandbox: {} });
    assert.match((await setup()).stdout, /asks for it, so no agent handed off in "Test" will start\. Set "sandbox": false.*every machine that has this config/);
    assert.deepEqual(read(config), { ...before, sandbox: {} });
});

test('on macOS, a handoff in a workspace with a sandbox block is refused before it makes an account or a tab', async () => {
    const h = newHome({ entry: { launcher: undefined, sandbox: {} } });
    const world = readFileSync(join(h.home, 'world.json'), 'utf8');
    for (const more of [[], ['--dry-run']]) {
        const r = await h.run(['handoff', '--no-worktree', '--note', 'go', ...more], { ...onMac, HERDR_PANE_ID: 'w1:p1', KRONIK_SANDBOX_SCRIPT: '' });
        assert.equal(r.status, 1);
        assert.match(r.stderr, /runs only on Linux so far.*set "sandbox": false.*every machine that has this config/);
    }
    assert.equal(h.accounts().length, 1);
    assert.deepEqual(h.calls(), []);
    assert.equal(readFileSync(join(h.home, 'world.json'), 'utf8'), world);
});
