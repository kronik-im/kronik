// The one-off script that replaces the accounts not named after their agents, against a
// stand-in converse and Herdr.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'kronik-replace-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const script = new URL('../scripts/replace-old-accounts.js', import.meta.url).pathname;
const ROOM = 'test@conference.example.org';

// The server is files: server/ has the registered JIDs, members/ those in the
// room and keys/ those with a password. fail.json: commands that fail.
const CONVERSE = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const home = process.env.HOME, dir = home + '/.config/converse/accounts', argv = process.argv.slice(2), line = argv.join(' ');
const as = argv[argv.indexOf('--account') + 1] ?? process.env.CONVERSE_ACCOUNT;
const out = (x) => console.log(JSON.stringify(x));
const jidOf = (name) => JSON.parse(fs.readFileSync(path.join(dir, name + '.json'))).jid;
const put = (d, name) => { fs.mkdirSync(home + '/' + d, { recursive: true }); fs.writeFileSync(home + '/' + d + '/' + name, ''); };
const failing = fs.existsSync(home + '/fail.json') ? JSON.parse(fs.readFileSync(home + '/fail.json')) : [];
if (failing.some((f) => line.startsWith(f))) { console.error('injected'); process.exit(1); }
if (line === 'accounts --json') {
    for (const f of fs.readdirSync(dir).sort()) out({ name: f.slice(0, -5), config: path.join(dir, f), jid: jidOf(f.slice(0, -5)) });
} else if (line === 'daemon status --all --json') out({ account: 'test-tab-1', started: '2026-01-01T00:00:00Z' });
else {
    fs.appendFileSync(home + '/calls', line + '\\n');
    if (line.startsWith('daemon start')) out({ connected: true, authenticated: true });
    else if (line.startsWith('invites create')) out({ token: 'T' });
    else if (line.startsWith('accounts register')) { put('server', jidOf(as)); put('keys', jidOf(as)); }
    else if (line.startsWith('rooms config set')) { for (const j of JSON.parse(fs.readFileSync(0)).affiliations.member) put('members', j); out({ kept: [] }); }
    else if (!line.startsWith('daemon stop')) { console.error('unexpected: ' + line); process.exit(1); }
}
`;
const CLIENT = `export const loadConfig = () => ({});
export const connect = async () => ({ request: async () => {}, close() {} });
`;
const HERDR = `#!${process.execPath}
const w = JSON.parse(require('fs').readFileSync(process.env.HOME + '/world.json')), [noun, verb] = process.argv.slice(2);
if (verb !== 'list') { console.error('unexpected: ' + noun + ' ' + verb); process.exit(1); }
console.log(JSON.stringify({ result: { [noun + 's']: w[noun + 's'] } }));
`;

/** Every file under a directory, with its contents. */
const snapshot = (dir) =>
    readdirSync(dir, { recursive: true }).filter((f) => statSync(join(dir, f)).isFile()).sort().map((f) => [f, readFileSync(join(dir, f), 'utf8')]);

/** A home with these agent accounts, { name: changes to its config }. `running` has a running agent. */
function newHome(accounts, { running, config = {} } = {}) {
    const home = mkdtempSync(join(root, 'home-'));
    const write = (file, value) => {
        mkdirSync(dirname(join(home, file)), { recursive: true });
        writeFileSync(join(home, file), typeof value === 'string' ? value : JSON.stringify(value));
    };
    for (const [name, body] of [['converse', CONVERSE], ['herdr', HERDR]]) {
        write(`bin/${name}`, body);
        chmodSync(join(home, 'bin', name), 0o755);
    }
    write('node_modules/@converse/daemon/package.json', { type: 'module', exports: { './client': './client.js' } });
    write('node_modules/@converse/daemon/client.js', CLIENT);
    write('bin/secret-tool', `#!/bin/sh\n[ -e "${home}/keys/$5" ] && echo hunter2\n`);
    chmodSync(join(home, 'bin/secret-tool'), 0o755);
    write('.config/kronik/config.json', { workspaces: { Test: { room: ROOM } }, ...config });
    write('.config/converse/accounts/me.json', { jid: 'me@example.org', mode: 'as_user' });
    for (const [name, more] of Object.entries(accounts)) {
        write(`.config/converse/accounts/${name}.json`, { jid: `${name}@example.org`, owner: 'me@example.org', mode: 'bot', policy: { rooms: [ROOM] }, ...more });
    }
    write(`.config/converse/rooms/${ROOM}.json`, { affiliations: { member: ['test-tab-1@example.org'] } });
    write('world.json', { workspaces: [], tabs: [], panes: [{ pane_id: 'p1', tab_id: 't1', workspace_id: 'w1', agent: running ? 'claude' : null }] });
    if (running) write('state/agents/p1.json', { account: running, at: 1 });
    const run = (args, env = {}) =>
        spawnSync(process.execPath, [script, ...args], {
            cwd: home,
            encoding: 'utf8',
            env: { PATH: `${home}/bin:/usr/bin:/bin`, HOME: home, HERDR_BIN_PATH: join(home, 'bin/herdr'), KRONIK_STATE_DIR: join(home, 'state'), ...env },
        });
    const at = (file) => join(home, file);
    const ls = (dir) => (existsSync(at(dir)) ? readdirSync(at(dir)).sort() : []);
    return { home, run, write, ls, account: (name) => JSON.parse(readFileSync(at(`.config/converse/accounts/${name}.json`), 'utf8')), calls: () => (existsSync(at('calls')) ? readFileSync(at('calls'), 'utf8') : '') };
}

function dryRun(accounts, { args = ['--dry-run'], env, ...more } = {}) {
    const h = newHome(accounts, more);
    const before = snapshot(h.home);
    const r = h.run(args, env);
    assert.deepEqual(snapshot(h.home), before, 'it changed something');
    return r;
}

test('a dry run lists each old account, its new one and the steps, and leaves the others out', () => {
    const r = dryRun({ 'test-tab-1': { nick: 'bender' }, 'test-tab-2': { nick: 'gizmo' }, marvin: { nick: 'marvin' } });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /Test: 2 accounts to replace\n {2}Takes 2 invites, made as "me"/);
    const [, one, two] = r.stdout.split(/\n\n {2}(?=test-)/);
    assert.match(one, /^test-tab-1 -> bender\n/);
    for (const step of [
        'Stop its daemon', /Move .*accounts\/test-tab-1\.json away/, 'Register bender@example.org',
        `Make it a member of ${ROOM}, as "me"`, /Take test-tab-1@example\.org off .* out of .*rooms\/test@conference/, 'Delete test-tab-1@example.org from the server',
    ]) assert.ok(typeof step === 'string' ? one.includes(step) : step.test(one), `${step} in ${one}`);
    assert.match(two, /^test-tab-2 -> gizmo\n/);
    assert.doesNotMatch(two, /Stop its daemon|out of/);
    assert.doesNotMatch(r.stdout, /marvin/);
    assert.match(r.stdout, /In all, 2 accounts to replace, with 2 invites/);
});

test('an account with a running agent has to wait, and the others are still listed', () => {
    const r = dryRun({ 'test-tab-1': { nick: 'bender' }, 'test-tab-2': { nick: 'gizmo' } }, { running: 'test-tab-1' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /test-tab-1 -> bender\n {4}Can't replace it yet: its agent is running/);
    assert.match(r.stdout, /Register gizmo@example\.org/);
});

test('a name or an address that another account has is a problem, and so is an owner on another server', () => {
    const shared = dryRun({ 'test-tab-1': { nick: 'bender' }, 'test-tab-2': { nick: 'bender' } });
    assert.equal(shared.status, 1);
    assert.equal(shared.stdout.match(/another account has the name "bender" too/g).length, 2);
    const taken = dryRun({ 'test-tab-1': { nick: 'bender' }, spare: { jid: 'Bender@example.org', nick: 'spare', policy: {} } });
    assert.equal(taken.status, 1);
    assert.match(taken.stdout, /"spare" has that name or address already/);
    const elsewhere = dryRun({ 'test-tab-1': { nick: 'bender', jid: 'test-tab-1@other.example' } });
    assert.equal(elsewhere.status, 1);
    assert.match(elsewhere.stdout, /Can't start: .*gives invites only to accounts of its own/);
});

test('with none left it says so, and it refuses to run in a sandbox or for an account there is not', () => {
    const none = dryRun({ marvin: { nick: 'marvin' } });
    assert.equal(none.status, 0, none.stderr);
    assert.match(none.stdout, /nothing to replace/);
    assert.match(dryRun({}, { config: { workspaces: { Test: {} } } }).stdout, /Can't start: "Test" has no "room"/);
    assert.match(dryRun({}, { env: { KRONIK_SOCKET: '/x' } }).stderr, /outside any sandbox/);
    const other = dryRun({ 'test-tab-1': { nick: 'bender' } }, { args: ['--dry-run', '--only', 'marvin'] });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /no account marvin to replace/);
    assert.match(dryRun({ 'test-tab-1': { nick: 'bender' }, 'test-tab-2': { nick: 'gizmo' } }, { args: ['--dry-run', '--only', 'test-tab-2'] }).stdout, /Test: 1 account to replace/);
});

test('a run makes the new accounts, puts the old configs away and says how to delete the old accounts', () => {
    const h = newHome({ 'test-tab-1': { nick: 'bender', password: 'old' }, 'test-tab-2': { nick: 'gizmo' }, marvin: { nick: 'marvin' } });
    const r = h.run([]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(h.ls('.config/converse/accounts'), ['bender.json', 'gizmo.json', 'marvin.json', 'me.json']);
    assert.deepEqual(h.ls('.config/converse/replaced-accounts'), ['test-tab-1.json', 'test-tab-2.json']);
    assert.deepEqual(h.account('bender'), { jid: 'bender@example.org', owner: 'me@example.org', mode: 'bot', policy: { rooms: [ROOM] }, nick: 'bender' });
    assert.deepEqual([h.ls('server'), h.ls('members')], [['bender@example.org', 'gizmo@example.org'], ['bender@example.org', 'gizmo@example.org']]);
    assert.deepEqual(JSON.parse(readFileSync(join(h.home, `.config/converse/rooms/${ROOM}.json`), 'utf8')).affiliations.member, ['bender@example.org']);
    assert.match(r.stdout, /ejabberdctl set_room_affiliation test conference\.example\.org test-tab-1 example\.org none\n/);
    assert.match(r.stdout, /ejabberdctl unregister test-tab-2 example\.org\n/);
    assert.doesNotMatch(r.stdout, /unregister (bender|gizmo|marvin)/);
});

test('a run that fails leaves the old account in place, stops, and goes on the next time', () => {
    const h = newHome({ 'test-tab-1': { nick: 'bender' }, 'test-tab-2': { nick: 'gizmo' } });
    h.write('fail.json', ['rooms config set']);
    const r = h.run([]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /test-tab-1: not replaced: .*couldn't make bender@example\.org a member/);
    assert.match(r.stderr, /start no agents and don't run kronik setup/);
    assert.doesNotMatch(r.stderr, /test-tab-2/);
    assert.doesNotMatch(r.stdout, /ejabberdctl/);
    assert.deepEqual(h.ls('.config/converse/accounts'), ['bender.json', 'me.json', 'test-tab-1.json', 'test-tab-2.json']);
    h.write('fail.json', []);
    assert.equal(h.run([]).status, 0);
    assert.deepEqual(h.ls('.config/converse/accounts'), ['bender.json', 'gizmo.json', 'me.json']);
    assert.equal(h.calls().match(/^accounts register/gm).length, 2);
});

test('an account whose address is right already only has its config renamed, and is never up for deletion', () => {
    const h = newHome({ 'test-tab-1': { nick: 'bender', jid: 'bender@example.org' } });
    assert.match(h.run(['--dry-run']).stdout, /Rename .*test-tab-1\.json to bender\.json: its address is right already[^]*with 0 invites/);
    const r = h.run([]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(h.account('bender').jid, 'bender@example.org');
    assert.deepEqual(h.ls('.config/converse/accounts'), ['bender.json', 'me.json']);
    assert.doesNotMatch(r.stdout, /ejabberdctl|secret-tool/);
    assert.doesNotMatch(h.calls(), /register|invites/);
});

test('an account whose config has the new name but not its address, or that has no usable nick, is a problem', () => {
    const h = newHome({ bender: { nick: 'bender', jid: 'test-bender@example.org' }, 'test-tab-3': { nick: 'tab-3' } });
    for (const args of [['--dry-run'], []]) {
        const r = h.run(args);
        assert.equal(r.status, 1);
        assert.match(r.stdout + r.stderr, /first run "converse daemon stop --account bender", and rename .*bender\.json to old-bender\.json/);
        assert.match(r.stdout + r.stderr, /test-tab-3[^]*no agent's: set "mode" to "bot" and "nick"/);
        assert.doesNotMatch(r.stdout, /ejabberdctl/);
    }
    assert.deepEqual(h.ls('.config/converse/accounts'), ['bender.json', 'me.json', 'test-tab-3.json']);
    assert.deepEqual(h.ls('server'), []);
});

test("the user's own account is no agent's, a problem stops only its own account, and a running agent goes first", () => {
    const own = { config: { workspaces: { Test: { room: ROOM, owner_account: 'boss', invite_account: 'me' } } } };
    const h = newHome({ boss: { mode: undefined }, bender: { nick: 'bender', jid: 'bender-1@other.example' }, 'test-tab-2': { nick: 'gizmo' } }, own);
    const r = h.run([]);
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stdout + r.stderr, /boss: |invite_account/);
    assert.match(r.stderr, /bender: not replaced: its config has the new name already/);
    assert.match(r.stdout, /test-tab-2 -> gizmo/);
    const running = dryRun({ bender: { nick: 'bender', jid: 'old@example.org' } }, { running: 'bender' });
    assert.match(running.stdout, /its agent is running/);
    assert.doesNotMatch(running.stdout, /undefined/);
    assert.doesNotMatch(running.stdout, /rename/);
});
