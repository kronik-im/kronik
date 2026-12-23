// `kronik setup` with a room and accounts, run as a command, with a stand-in
// converse that keeps its room in a file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { completeAccount, completeSpec } from '../src/account-files.js';

const root = mkdtempSync(join(tmpdir(), 'kronik-setup-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const kronik = new URL('../bin/kronik.js', import.meta.url).pathname;
const ROOM = 'webshop@conference.example.org';
const ME = { jid: 'me@example.org', mode: 'as_user', websocket_url: 'wss://example.org/ws' };
// Those of Kronik's names that are given out first.
const NAMES = ['bender', 'gizmo', 'einstein', 'marvin'];
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, value) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
};

// Merges a spec into the room as converse does: `room.json` is
// { settings, members, banned }, and `world.json` says what goes wrong, and
// which daemons run.
const CONVERSE = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const home = process.env.HOME, dir = home + '/.config/converse', roomFile = home + '/room.json';
const a = process.argv.slice(2), world = JSON.parse(fs.readFileSync(home + '/world.json'));
fs.appendFileSync(home + '/calls', a.join(' ') + '\\n');
const out = (x) => console.log(JSON.stringify(x));
const has = (s) => a.join(' ').startsWith(s);
if (has('accounts --json')) {
    for (const f of fs.existsSync(dir + '/accounts') ? fs.readdirSync(dir + '/accounts').sort() : []) {
        const config = path.join(dir, 'accounts', f);
        let jid = null; try { jid = JSON.parse(fs.readFileSync(config)).jid; } catch {}
        out({ name: f.slice(0, -5), config, jid, default: f === 'default.json' });
    }
} else if (has('daemon status --all')) world.running.forEach((account) => out({ account, started: world.started ?? new Date(0).toISOString() }));
else if (has('daemon start')) out({ connected: true, authenticated: true });
else if (has('invites create')) { if (!world.invites) { console.error('no invites for you'); process.exit(10); } out({ token: 'T' }); }
else if (has('accounts register')) { const j = JSON.parse(fs.readFileSync(dir + '/accounts/' + a.at(-1) + '.json')).jid; fs.mkdirSync(home + '/keys', { recursive: true }); fs.writeFileSync(home + '/keys/' + j, ''); }
else if (has('contacts add')) out({});
else if (has('rooms')) {
    if (world.refuse) { console.error('not the owner'); process.exit(10); }
    const there = fs.existsSync(roomFile);
    if (a.includes('--file')) { out({ changes: [], affiliations: [], kept: [] }); process.exit(); }
    if (has('rooms create') && there) { out({ created: false, affiliations: [], kept: [] }); process.exit(); }
    const spec = JSON.parse(fs.readFileSync(dir + '/rooms/' + a[a.indexOf('--json') - 1] + '.json'));
    const room = there ? JSON.parse(fs.readFileSync(roomFile)) : { settings: {}, members: [], banned: [] };
    const changes = Object.entries(spec.settings).filter(([k, v]) => room.settings[k] !== v).map(([name, to]) => ({ name, from: room.settings[name], to }));
    Object.assign(room.settings, spec.settings);
    const add = spec.affiliations.member.filter((j) => !room.members.includes(j));
    const kept = add.filter((j) => room.banned.includes(j)).map((jid) => ({ jid, affiliation: 'outcast', asked: 'member' }));
    const affiliations = add.filter((j) => !room.banned.includes(j)).map((jid) => ({ jid, affiliation: 'member' }));
    room.members.push(...affiliations.map((g) => g.jid));
    fs.writeFileSync(roomFile, JSON.stringify(room));
    out(there ? { changes, affiliations, kept } : { created: true, affiliations, kept });
}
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

/** A home with the user's own converse account, and the command run in it. */
function newHome({ accounts = { me: ME }, config } = {}) {
    const home = mkdtempSync(join(root, 'home-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    const script = (name, body) => {
        writeFileSync(join(bin, name), body);
        chmodSync(join(bin, name), 0o755);
    };
    script('converse', CONVERSE);
    const module = join(home, 'node_modules/@converse/daemon');
    write(join(module, 'package.json'), { type: 'module', exports: { './client': './client.js' } });
    writeFileSync(join(module, 'client.js'), CLIENT);
    // A keyring that has the passwords of the JIDs in keys/.
    script('secret-tool', `#!/bin/sh\n[ -e "${home}/keys/$5" ] && echo hunter2\n`);
    script('security', `#!/bin/sh\n[ -e "${home}/keys/$5" ] && echo hunter2\n`);
    // Herdr, with panes.json for its panes.
    script('herdr', `#!/bin/sh\n[ "$1 $2" = "pane list" ] && cat "${home}/panes.json"\n`);
    write(join(home, 'world.json'), { running: [], invites: true });
    const h = {
        home,
        account: (name) => join(home, '.config/converse/accounts', `${name}.json`),
        spec: join(home, '.config/converse/rooms', `${ROOM}.json`),
        config: join(home, '.config/kronik/config.json'),
        room: join(home, 'room.json'),
        calls: () => readFileSync(join(home, 'calls'), 'utf8'),
        run: (args, env = {}) =>
            spawnSync(process.execPath, [kronik, 'setup', ...args], {
                encoding: 'utf8',
                env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, HERDR_BIN_PATH: join(bin, 'herdr'), KRONIK_STATE_DIR: join(home, 'state'), ...env },
            }),
        setup: (tabs, ...more) => h.run(['Webshop', '--room', ROOM, '--agents', String(tabs), ...more]),
        /** Every config file's contents, to see that nothing changed. */
        files: () =>
            readdirSync(join(home, '.config'), { recursive: true, withFileTypes: true })
                .filter((f) => f.isFile())
                .map((f) => [join(f.parentPath, f.name), readFileSync(join(f.parentPath, f.name), 'utf8')])
                .sort(),
    };
    for (const [name, value] of Object.entries(accounts)) write(h.account(name), value);
    if (config) write(h.config, config);
    return h;
}

const ok = (r) => assert.equal(r.status, 0, r.stderr);

test('one command lists the workspace, writes the accounts and creates the room', () => {
    const h = newHome();
    const r = h.setup(3);
    ok(r);
    assert.equal(r.stderr, '');
    assert.deepEqual(read(h.config), { workspaces: { Webshop: { sandbox: {} } } });
    assert.deepEqual(read(h.account('webshop-bender')), {
        jid: 'webshop-bender@example.org',
        owner: 'me@example.org',
        websocket_url: 'wss://example.org/ws',
        mode: 'bot',
        nick: 'bender',
        rooms: { [ROOM]: {} },
        policy: { rooms: [ROOM, 'webshop-*@conference.example.org'], presence: true },
    });
    assert.equal(statSync(h.account('webshop-bender')).mode & 0o777, 0o600);
    assert.equal(new Set([1, 2, 3].map((n) => read(h.account(`webshop-${NAMES[n - 1]}`)).nick)).size, 3);
    const room = read(h.room);
    assert.deepEqual(room.members, [1, 2, 3].map((n) => `webshop-${NAMES[n - 1]}@example.org`));
    assert.deepEqual(room.settings, { persistentroom: true, membersonly: true, publicroom: false, whois: 'anyone', passwordprotectedroom: false });
    assert.match(h.calls(), new RegExp(`^rooms create ${ROOM} --json --account me$`, 'm'));
    assert.match(r.stdout, /Registered webshop-bender, webshop-gizmo, webshop-einstein\./);
    assert.match(h.calls(), /^contacts add me@example\.org --approve --account webshop-einstein$/m);
});

test('running it again changes nothing and says so; a higher --agents adds only the new accounts', () => {
    const h = newHome();
    ok(h.setup(2));
    const before = h.files();
    const again = h.setup(2);
    ok(again);
    assert.match(again.stdout, /^Nothing to change/);
    assert.deepEqual(h.files(), before);

    ok(h.setup(4));
    const after = new Map(h.files());
    for (const [file, text] of before) if (file !== h.spec) assert.equal(after.get(file), text);
    assert.equal(after.size, before.length + 2);
    assert.equal(read(h.room).members.length, 4);
});

test('only the accounts with no password are registered', () => {
    const h = newHome();
    write(join(h.home, 'keys/webshop-gizmo@example.org'), '');
    write(h.account('webshop-tab-2'), { password: 'in-the-file' });
    const r = h.setup(3);
    ok(r);
    assert.deepEqual(h.calls().match(/^accounts register.*/gm), ['accounts register --token T --json --account webshop-einstein']);
    assert.doesNotMatch(r.stdout + r.stderr, /hunter2|in-the-file/);
    assert.equal(read(h.account('webshop-tab-2')).password, 'in-the-file');
});

test('a room that lost a setting or a member is repaired', () => {
    const h = newHome();
    ok(h.setup(2));
    const room = read(h.room);
    room.settings.membersonly = false;
    room.members.pop();
    write(h.room, room);
    const r = h.setup(2);
    ok(r);
    assert.match(r.stdout, /Changed membersonly .* from false to true/);
    assert.match(r.stdout, /webshop-gizmo@example\.org \(member\)/);
    assert.equal(read(h.room).settings.membersonly, true);
    assert.equal(read(h.room).members.length, 2);
});

test('a banned agent is reported, not let in', () => {
    const h = newHome();
    write(h.room, { settings: {}, members: [], banned: ['webshop-bender@example.org'] });
    const r = h.setup(1);
    ok(r);
    assert.match(r.stderr, /webshop-bender@example\.org is banned .*--unban/);
    assert.deepEqual(read(h.room).members, []);
});

test("the user's own values stay, what is missing is added, and conflicts are reported", () => {
    const h = newHome({
        accounts: {
            me: ME,
            'webshop-tab-1': { jid: 'other@example.org', owner: 'boss@example.org', nick: 'custom', resource: 'x', policy: { allow: ['a@b.c'] } },
        },
        config: { names: ['alice', 'robert'], workspaces: { Webshop: { launcher: '~/x.sh', sandbox: { allow: ['ssh'] } } } },
    });
    write(h.spec, { settings: { whois: 'moderators', roomname: 'Shop' }, affiliations: { admin: ['webshop-alice@example.org'] } });
    const r = h.setup(2, '--owner', 'me@example.org');
    ok(r);
    const own = read(h.account('webshop-tab-1'));
    assert.deepEqual([own.jid, own.owner, own.nick, own.resource, own.policy.allow], ['other@example.org', 'boss@example.org', 'custom', 'x', ['a@b.c']]);
    assert.deepEqual([own.mode, own.policy.presence, own.policy.rooms[0]], ['bot', true, ROOM]);
    assert.match(r.stderr, /"jid" is "other@example\.org"/);
    assert.match(r.stderr, /"owner" is "boss@example\.org"/);
    assert.match(r.stderr, /"whois" is "moderators"/);
    assert.deepEqual(read(h.config).workspaces.Webshop, { launcher: '~/x.sh', sandbox: { allow: ['ssh'] } });
    assert.equal(read(h.account('webshop-alice')).nick, 'alice');
    const spec = read(h.spec);
    assert.deepEqual([spec.settings.whois, spec.settings.roomname, spec.settings.membersonly], ['moderators', 'Shop', true]);
    // The agent joins as the JID it has.
    assert.deepEqual(spec.affiliations, { admin: ['webshop-alice@example.org'], member: ['other@example.org'] });
});

test('what the user has to fix first is said, and nothing is written', () => {
    const two = { me: ME, work: { ...ME, jid: 'work@example.org' } };
    const cases = [
        [{ accounts: {} }, [], /your own converse account isn't set up/],
        [{ accounts: two }, [], /Name it with --as: me, work/],
        [{}, ['--as', 'nobody'], /no converse account "nobody"/],
        [{}, ['--domain', 'agents.example.net'], /give that server's --websocket-url/],
        [{ config: { workspaces: { Old: { account_prefix: 'webshop' } } } }, [], /"Old" has the account prefix/],
        [{ config: { workspaces: { Webshop: { account_prefix: 'shop' } } } }, ['--prefix', 'web'], /has the account prefix "shop"/],
        [{ config: { names: ['alice'], workspaces: {} } }, [], /more agent accounts than names/],
        [{ accounts: { me: ME, 'webshop-tab-2': { policy: { rooms: 'x' } } } }, [], /webshop-tab-2\.json can't be used: "policy\.rooms"/],
    ];
    for (const [setup, args, why] of cases) {
        const h = newHome(setup);
        mkdirSync(join(h.home, '.config'), { recursive: true });
        const before = h.files();
        const r = h.setup(2, ...args);
        assert.notEqual(r.status, 0, String(why));
        assert.match(r.stderr, why);
        assert.deepEqual(h.files(), before);
        assert.equal(existsSync(h.room), false);
    }
    const h = newHome();
    const missing = h.run(['Webshop', '--room', ROOM, '--agents', '2'], { KRONIK_CONVERSE_BIN: '/nonexistent/converse' });
    assert.match(missing.stderr, /converse is not installed; get it with/);
    assert.match(h.run(['Webshop', '--room', ROOM, '--agents', '2'], { KRONIK_SOCKET: '/x' }).stderr, /run it yourself/);
    for (const args of [['--room', ROOM], ['--agents', '2'], ['--room', 'x', '--agents', '2'], ['--room', ROOM, '--agents', '0']]) {
        assert.equal(h.run(['Webshop', ...args]).status, 2, args.join(' '));
    }
    assert.equal(existsSync(h.config), false);
});

test("a broken config is named, without quoting it, since it may hold a password", () => {
    const h = newHome();
    writeFileSync(h.account('webshop-tab-1'), '{"password": "hunter2",');
    const r = h.setup(1);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /webshop-tab-1\.json is not valid JSON/);
    assert.doesNotMatch(r.stderr, /hunter2/);
});

test('agents on another server, with a prefix of their own; a later run finds that server itself', () => {
    const h = newHome();
    ok(h.setup(1, '--domain', 'agents.example.net', '--websocket-url', 'wss://agents.example.net/ws', '--prefix', 'shop', '--owner', 'Boss@example.org'));
    assert.deepEqual(read(h.config).workspaces.Webshop, { account_prefix: 'shop', sandbox: {} });
    const own = read(h.account('shop-bender'));
    assert.deepEqual([own.jid, own.websocket_url, own.owner], ['shop-bender@agents.example.net', 'wss://agents.example.net/ws', 'boss@example.org']);
    // The user, under another JID than the room's owner, has to get in too.
    assert.deepEqual(read(h.room).members, ['shop-bender@agents.example.net', 'boss@example.org']);
    ok(h.setup(2));
    assert.equal(read(h.account('shop-gizmo')).jid, 'shop-gizmo@agents.example.net');
});

test("a room that isn't the user's leaves the configs written, and fails", () => {
    const h = newHome();
    write(join(h.home, 'world.json'), { running: [], refuse: true });
    const r = h.setup(1);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /isn't set up: "me" doesn't own it/);
    assert.ok(existsSync(h.account('webshop-bender')));
    write(join(h.home, 'world.json'), { running: [] });
    ok(h.setup(1));
    assert.ok(existsSync(h.room));
});

test("a changed account's daemon restarts only when Herdr shows its agent idle", () => {
    const h = newHome();
    ok(h.setup(4));
    writeFileSync(join(h.home, 'calls'), '');
    for (const n of [1, 2, 3, 4]) {
        const own = read(h.account(`webshop-${NAMES[n - 1]}`));
        delete own.policy.presence;
        write(h.account(`webshop-${NAMES[n - 1]}`), own);
        write(join(h.home, `state/agents/p${n}.json`), { account: `webshop-${NAMES[n - 1]}`, at: 1 });
    }
    // The third has no agent in its pane, and the fourth no daemon.
    write(join(h.home, 'world.json'), { running: ['webshop-bender', 'webshop-gizmo', 'webshop-einstein'] });
    const pane = (n, agent_status) => ({ pane_id: `p${n}`, ...(agent_status && { agent: 'claude', agent_status }) });
    write(join(h.home, 'panes.json'), { result: { panes: [pane(1, 'idle'), pane(2, 'working'), pane(3), pane(4, 'idle')] } });
    const r = h.setup(4);
    ok(r);
    assert.deepEqual(h.calls().match(/daemon stop .*/g), ['daemon stop --account webshop-bender']);
    assert.match(r.stdout, /Restarted the converse daemons of webshop-bender,/);
    assert.match(r.stdout, /Restart these .*\n {2}converse daemon stop --account webshop-einstein\n {2}converse daemon stop --account webshop-gizmo\n/);
});

test('an account whose workspace room is another one is reported, and a wider pattern will do', () => {
    const want = { jid: 'a@x.org', owner: 'o@x.org', nick: 'bender', room: ROOM };
    const r = completeAccount({ policy: { rooms: ['old@conference.example.org', '*@conference.example.org'] } }, want);
    assert.deepEqual(r.config.policy.rooms, ['old@conference.example.org', '*@conference.example.org', ROOM]);
    assert.match(r.conflicts.join(), /its workspace room.* is old@conference/);
    assert.deepEqual(completeAccount(r.config, want).added, []);
});

test("a spec's values in converse's own spelling are not conflicts", () => {
    const { added, conflicts } = completeSpec({ settings: { membersonly: 'true', publicroom: '0' }, affiliations: { outcast: ['b@x.org'] } }, ['b@x.org']);
    assert.deepEqual(added, ['persistentroom', 'whois', 'passwordprotectedroom']);
    assert.deepEqual(conflicts, ['b@x.org is banned']);
});

test('a sandbox the user turned off stays off', () => {
    const h = newHome({ config: { workspaces: { Webshop: { sandbox: false } } } });
    const r = h.setup(1);
    ok(r);
    assert.equal(read(h.config).workspaces.Webshop.sandbox, false);
    assert.doesNotMatch(r.stdout, /sandbox block/);
});

test('new accounts get the owner the others have, with no --owner', () => {
    const h = newHome();
    ok(h.setup(1, '--owner', 'boss@example.org'));
    const r = h.setup(2);
    ok(r);
    assert.equal(r.stderr, '');
    assert.equal(read(h.account('webshop-gizmo')).owner, 'boss@example.org');
});

test("an agent's account is never taken for the user's own, nor its JID for the owner's", () => {
    const old = { jid: 'old-tab-1@example.org', owner: 'me@example.org', mode: 'bot', websocket_url: ME.websocket_url };
    const tab = { ...old, jid: 'webshop-tab-1@example.org' };
    const cases = [
        [{ 'old-tab-1': old }, [], /your own converse account isn't set up/],
        [{ me: ME, 'webshop-tab-1': tab }, ['--as', 'webshop-tab-1'], /"webshop-tab-1" is an agent's account/],
        [{ me: ME }, ['--owner', 'webshop-bender@example.org'], /the owner can't be webshop-bender@example\.org/],
    ];
    for (const [accounts, args, why] of cases) {
        const h = newHome({ accounts });
        const before = h.files();
        const r = h.setup(1, ...args);
        assert.notEqual(r.status, 0, String(why));
        assert.match(r.stderr, why);
        assert.deepEqual(h.files(), before);
    }
    // A leftover agent account doesn't make the user name their own.
    const h = newHome({ accounts: { me: ME, 'old-tab-1': old } });
    ok(h.setup(1));
    assert.equal(read(h.account('webshop-bender')).owner, 'me@example.org');
    // One that only looks after rooms, named on purpose, has the user as its owner.
    const admin = newHome({ accounts: { rooms: { ...old, jid: 'rooms@example.org' } } });
    ok(admin.setup(1, '--as', 'rooms'));
    assert.equal(read(admin.account('webshop-bender')).owner, 'me@example.org');
});

test('an account with an invalid JID is named before anything is written', () => {
    const h = newHome({ accounts: { me: ME, 'webshop-tab-1': { jid: 'bad' } } });
    const before = h.files();
    const r = h.setup(1);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /webshop-tab-1\.json can't be used: "jid" must be a JID/);
    assert.deepEqual(h.files(), before);
});

test("with no workspace named, another Herdr workspace's entry is left alone", () => {
    const h = newHome({ config: { workspaces: { Webshop: {} } } });
    write(join(h.home, 'state/workspaces/w1.json'), 'Webshop');
    writeFileSync(
        join(h.home, 'bin/herdr'),
        `#!/bin/sh
case "$1 $2" in
"workspace list") echo '{"result":{"workspaces":[{"workspace_id":"w1","label":"Shop"},{"workspace_id":"w2","label":"Webshop"}]}}';;
"workspace get") echo '{"result":{"workspace":{"workspace_id":"w2","label":"Webshop"}}}';;
esac
`,
    );
    const before = h.files();
    const r = h.run(['--room', ROOM, '--agents', '1'], { HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'w2' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /belongs to another Herdr workspace \(w1\)/);
    assert.deepEqual(h.files(), before);
});

test('a lower --agents leaves no existing account out of the room', () => {
    const h = newHome({ accounts: { me: ME, 'webshop-tab-1': {}, 'webshop-tab-3': {}, 'webshop-yoda': { mode: 'bot', nick: 'yoda' } } });
    ok(h.run(['Webshop', '--room', ROOM, '--tabs', '1'])); // Its old name.
    const all = ['webshop-tab-1', 'webshop-tab-3', 'webshop-yoda'];
    assert.deepEqual(read(h.room).members, all.map((a) => `${a}@example.org`));
    // One more goes beside them, named after its agent.
    ok(h.setup(4));
    assert.deepEqual(readdirSync(dirname(h.account('me'))), ['me', 'webshop-einstein', ...all].map((a) => `${a}.json`));
});

test('a daemon still on its old config is named again by the next run, until it restarts', () => {
    const h = newHome();
    ok(h.setup(1));
    write(join(h.home, 'world.json'), { running: ['webshop-bender'] });
    write(join(h.home, 'panes.json'), { result: { panes: [] } });
    const r = h.setup(1);
    ok(r);
    assert.match(r.stdout, /^Nothing to write/);
    assert.match(r.stdout, /Restart these .*\n {2}converse daemon stop --account webshop-bender\n/);
    write(join(h.home, 'world.json'), { running: ['webshop-bender'], started: new Date(Date.now() + 1000).toISOString() });
    const later = h.setup(1);
    assert.match(later.stdout, /^Nothing to change/);
    assert.doesNotMatch(later.stdout, /Restart these/);
});

test("a nick that won't do is reported, and an empty one filled in", () => {
    const h = newHome({
        accounts: {
            me: ME,
            'webshop-tab-1': { nick: 'gizmo' },
            'webshop-tab-2': { nick: 'gizmo' },
            'webshop-tab-3': { nick: 'Shop 3' },
            'webshop-tab-4': { nick: ' ' },
        },
    });
    const r = h.setup(4);
    ok(r);
    assert.deepEqual([1, 2, 3].map((n) => read(h.account(`webshop-tab-${n}`)).nick), ['gizmo', 'gizmo', 'Shop 3']);
    assert.match(read(h.account('webshop-tab-4')).nick, /^[a-z]{3,8}$/);
    assert.doesNotMatch(r.stderr, /webshop-tab-[14]\.json/);
    assert.match(r.stderr, /webshop-tab-2\.json .*"nick" is "gizmo".*change it there to one that's free, such as "bender"/);
    assert.match(r.stderr, /webshop-tab-3\.json .*"nick" is "Shop 3"/);
});

test("no agent gets the name the user's own account goes by in rooms", () => {
    const h = newHome({ accounts: { me: { ...ME, jid: 'bender@example.org' } } });
    ok(h.setup(1));
    assert.equal(read(h.account('webshop-gizmo')).nick, 'gizmo');
    assert.equal(existsSync(h.account('webshop-bender')), false);
});

test('without invites the accounts are left to register by hand, for no agent, until a later run finishes them', () => {
    const h = newHome();
    write(join(h.home, 'world.json'), { running: [] });
    const r = h.setup(2);
    ok(r);
    assert.match(r.stderr, /webshop-bender: couldn't register webshop-bender@example\.org: .*no invites for you/);
    assert.deepEqual(r.stdout.match(/register --account \S+/g), ['register --account webshop-bender', 'register --account webshop-gizmo']);
    assert.equal(h.calls().match(/^invites create/gm).length, 1);
    const unfinished = join(h.home, 'state/unfinished');
    assert.equal(readdirSync(unfinished).length, 2);
    // The user registers them.
    for (const n of [1, 2]) write(join(h.home, `keys/webshop-${NAMES[n - 1]}@example.org`), '');
    const again = h.setup(2);
    ok(again);
    assert.match(again.stdout, /Registered webshop-bender, webshop-gizmo\./);
    assert.deepEqual(readdirSync(unfinished), []);
    assert.equal(h.calls().match(/^invites create/gm).length, 1);
});

test('an account that runs is not taken for unregistered when the keyring is locked', () => {
    const h = newHome({ accounts: { me: ME, 'webshop-tab-1': { jid: 'webshop-tab-1@example.org' } } });
    write(join(h.home, 'world.json'), { running: ['webshop-tab-1'], started: new Date(Date.now() + 60_000).toISOString() });
    ok(h.setup(1));
    assert.equal(existsSync(join(h.home, 'state/unfinished')), false);
});

test('an account that was there and whose password is not found stays in use, and is reported', () => {
    const h = newHome();
    ok(h.setup(1));
    rmSync(join(h.home, 'keys'), { recursive: true });
    write(join(h.home, 'calls'), '');
    const r = h.setup(1);
    ok(r);
    assert.match(r.stderr, /found no password for webshop-bender, which is fine if your keyring is locked/);
    assert.deepEqual(readdirSync(join(h.home, 'state/unfinished')), []);
    assert.doesNotMatch(h.calls(), /^invites/m);
});

test('the accounts named with --as and --invites-as are kept for later, and one in the config is not replaced', () => {
    const there = { ...ME, jid: 'me@agents.example.net' };
    const h = newHome({ accounts: { me: ME, there } });
    const args = ['--domain', 'agents.example.net', '--websocket-url', 'wss://agents.example.net/ws', '--as', 'me', '--invites-as', 'there'];
    ok(h.setup(1, ...args));
    const { owner_account, invite_account } = read(h.config).workspaces.Webshop;
    assert.deepEqual([owner_account, invite_account], ['me', 'there']);
    assert.match(h.calls(), /^invites create webshop-bender --json --account there$/m);
    ok(h.setup(2));
    assert.match(h.setup(2, '--as', 'there').stderr, /has the "owner_account" "me"/);
});

test("an account named like an agent's that isn't one is left alone, and named unless it is the user's", () => {
    const admin = { ...ME, jid: 'admin@example.org', nick: 'admin' };
    const h = newHome({ accounts: { me: ME, 'webshop-admin': admin, 'webshop-gizmo': { mode: 'bot', nick: 'other' }, 'webshop-yoda': {}, 'webshop-rooms': { ...ME, mode: 'bot' } } });
    const r = h.setup(2, '--as', 'webshop-rooms');
    ok(r);
    assert.deepEqual(read(h.account('webshop-admin')), admin);
    assert.match(r.stderr, /no agent uses webshop-gizmo; if it is meant for one, set "mode" to "bot" and "nick" to "gizmo"/);
    assert.match(r.stderr, /no agent uses webshop-yoda;/);
    assert.doesNotMatch(r.stderr, /webshop-(admin|rooms)/);
    assert.deepEqual(read(h.room).members, ['webshop-bender@example.org', 'webshop-einstein@example.org']);
});

test('two accounts with the same name are reported', () => {
    const h = newHome({ accounts: { me: { ...ME, nick: 'yoda' }, 'webshop-yoda': { mode: 'bot', nick: 'yoda' } } });
    const r = h.setup(1);
    ok(r);
    assert.match(r.stderr, /webshop-yoda shares the name "yoda" with another account/);
});

test("a new account never gets the JID of the user's own, whose password is in the keyring", () => {
    const h = newHome({ accounts: { me: { ...ME, jid: 'webshop-bender@example.org' } } });
    write(join(h.home, 'keys/webshop-bender@example.org'), '');
    ok(h.setup(1));
    assert.equal(existsSync(h.account('webshop-bender')), false);
    assert.equal(read(h.account('webshop-gizmo')).jid, 'webshop-gizmo@example.org');
});
