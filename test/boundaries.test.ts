// What Herdr, converse, the config and the relay give is checked where it comes
// in, so that a wrong answer is named there and not met later as "undefined".

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'kronik-boundaries-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.KRONIK_CONFIG_DIR = dir;
process.env.KRONIK_STATE_DIR = join(dir, 'state');
process.env.HERDR_BIN_PATH = join(dir, 'herdr');
process.env.KRONIK_CONVERSE_BIN = join(dir, 'converse');
delete process.env.CONVERSE_SOCKET;

const herdr = await import('../dist/herdr/herdr.js');
const { addToWorkspace, addWorkspaceSandbox, loadConfig, workspacesOf } = await import('../dist/config.js');
const { workspaceConfig } = await import('../dist/herdr/workspace.js');
const converse = await import('../dist/converse.js');
const { accountConfig, accountRole, conditionOf } = converse;
const { allAgents } = await import('../dist/agents.js');
const { herdrHost } = await import('../dist/herdr/host.js');
const { handoff } = await import('../dist/handoff.js');
const { CommandError } = await import('../dist/exec.js');
const { NoAnswerError, RelayError, request, viaRelay } = await import('../dist/relay-socket.js');

const says = (bin: string, answer: unknown) => writeFileSync(bin, `#!/bin/sh\ncat <<'E'\n${JSON.stringify(answer)}\nE\n`, { mode: 0o755 });
const herdrSays = (answer: unknown) => says(process.env.HERDR_BIN_PATH!, answer);

test('an answer of Herdr without a field Kronik needs is an error that names the field', () => {
    herdrSays({ result: { pane: { pane_id: 'p1', workspace_id: 'w1' } } });
    assert.throws(() => herdr.getPane('p1'), /Herdr's pane has no "tab_id"/);
    herdrSays({ result: { pane: { pane_id: 'p1', tab_id: 't1', workspace_id: 'w1', agent: 7 } } });
    assert.throws(() => herdr.getPane('p1'), /"agent" that isn't a string/);
    herdrSays({ result: {} });
    assert.throws(() => herdr.listTabs(), /Herdr's tabs is not a list/);
    herdrSays({ error: 'no' });
    assert.throws(() => herdr.listTabs(), /herdr tab list gave no result/);
});

test('a pane whose shell or processes Herdr leaves out is not idle', () => {
    for (const process_info of [
        { pane_id: 'p1' },
        { shell_pid: 1 },
        { foreground_processes: [{ name: 'x' }] },
        { shell_pid: null, foreground_processes: [{ pid: 1 }] },
    ]) {
        herdrSays({ result: { process_info } });
        assert.equal(herdr.shellIdle('p1'), false, JSON.stringify(process_info));
    }
    herdrSays({ result: { process_info: { pane_id: 'p1' } } });
    assert.equal(herdr.shellPid('p1'), null);
    herdrSays({ result: { process_info: { shell_pid: 1, foreground_processes: [{ pid: 1 }] } } });
    assert.equal(herdr.shellIdle('p1'), true);
});

test('a rename that worked stands, whatever Herdr answers', () => {
    herdrSays({});
    herdr.renameTab('t1', 'bender: PR 7');
});

test('a config that is malformed at the top says so, and one bad entry leaves the others working', () => {
    const file = join(dir, 'config.json');
    const load = (config: unknown) => {
        writeFileSync(file, JSON.stringify(config));
        return loadConfig();
    };
    assert.throws(() => load(null), /can't read .*config\.json: it is not an object/);
    assert.throws(() => load({ workspaces: ['Shop'] }), /"workspaces" must be an object/);
    const config = load({ workspaces: { Shop: 'x', Bad: { launcher: 7 }, Web: { room: 'Web@c.org' } } });
    assert.deepEqual(
        workspacesOf(config).map((w) => w.room),
        [null, null, 'web@c.org'],
    );
    const live = ['Shop', 'Bad', 'Web'].map((label, i) => ({ workspace_id: `w${i}`, label }));
    assert.equal(workspaceConfig(config, live[2], { live })?.room, 'web@c.org');
    // What the relay asks for all of them.
    herdrSays({ result: { workspaces: live, panes: [], tabs: [] } });
    assert.deepEqual(allAgents({ config, accounts: [] }), []);
    addToWorkspace('Web', { max_agents: 3 });
    assert.deepEqual(loadConfig().workspaces.Web, { room: 'Web@c.org', max_agents: 3 });
});

test('a malformed launcher stops a handoff, which would have no sandbox without it', async () => {
    const workspace = { workspace_id: 'w1', label: 'Bad' };
    const config = { workspaces: { Bad: { room: 'b@c.org', launcher: 7, sandbox: {} } } };
    const ws = workspaceConfig(config, workspace, { live: [workspace] })!;
    herdrSays({ result: { tabs: [], panes: [] } });
    await assert.rejects(
        handoff({ ref: 'PR 2', dryRun: true }, { config, host: herdrHost, area: 'w1', ws, accounts: [], asker: null, cwd: dir }),
        /"launcher" of workspace "Bad" .* must be a string/,
    );
});

test('an entry that is not an object is not written over', () => {
    const file = join(dir, 'config.json');
    const text = JSON.stringify({ workspaces: { Shop: 'agents@c.org', Empty: null } });
    writeFileSync(file, text);
    assert.throws(() => addToWorkspace('Shop', { room: 'x@c.org' }), /workspace "Shop" .* must be an object/);
    assert.throws(() => addWorkspaceSandbox('Shop'), /workspace "Shop" .* must be an object/);
    assert.equal(readFileSync(file, 'utf8'), text);
    addToWorkspace('Empty', { room: 'x@c.org' });
    assert.deepEqual(loadConfig().workspaces, { Shop: 'agents@c.org', Empty: { room: 'x@c.org' } });
});

test("setup refuses a launcher that isn't a string, as a handoff does", () => {
    const file = join(dir, 'config.json');
    const text = JSON.stringify({ workspaces: { Shop: { launcher: 7 } } });
    writeFileSync(file, text);
    assert.throws(() => addWorkspaceSandbox('Shop'), /"launcher" of workspace "Shop" .* must be a string/);
    assert.equal(readFileSync(file, 'utf8'), text);
});

test('adding skill dirs to a sandbox block keeps the rest of it as it was', (t) => {
    // Elsewhere, nothing is added.
    const { platform } = process;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
    const file = join(dir, 'config.json');
    const sandbox = { rw_dirs: ['~/src'], env: { A: 'b' }, backend: 'bwrap' };
    writeFileSync(file, JSON.stringify({ workspaces: { Shop: { sandbox } } }));
    addWorkspaceSandbox('Shop', ['/skills']);
    assert.equal(JSON.stringify(JSON.parse(readFileSync(file, 'utf8')).workspaces.Shop.sandbox), JSON.stringify({ ...sandbox, skill_dirs: ['/skills'] }));
});

test('an answer of converse without what Kronik needs is an error that says so', async () => {
    const room = (r: object) => ({ created: true, affiliations: [], changes: [], kept: [], ...r });
    for (const [answer, ask, error] of [
        [{ name: 'bender' }, () => converse.listAccounts(), /account has no "config"/],
        [{ account: 'bender' }, () => converse.runningDaemons(), /daemon has no "started"/],
        [[], () => converse.connected('bender'), /daemon status is not an object/],
        [{}, () => converse.createInvite('bender', 'gizmo'), /invite has no "token"/],
        [{ jid: 'x@c.org' }, () => converse.occupants('bender', 'r@c.org'), /occupant has no "nick"/],
        [room({ kept: 'x' }), () => converse.addMember('bender', 'r@c.org', 'x@c.org'), /"kept" of the room is not a list/],
        [room({ kept: [{ affiliation: 'outcast' }] }), () => converse.addMember('bender', 'r@c.org', 'x@c.org'), /"kept" of the room has no "jid"/],
        [room({ changes: [{}] }), () => converse.applyRoomSpec('bender', 'r@c.org'), /change of the room has no "name"/],
    ] as [unknown, () => unknown, RegExp][]) {
        says(process.env.KRONIK_CONVERSE_BIN!, answer);
        await assert.rejects(async () => ask(), error);
    }
});

test('a line of converse watch gives its message, nothing when it has none, and an error when the message is malformed', () => {
    const line = (message: unknown) => JSON.stringify({ type: 'message', message });
    const message = { id: 'm1', nick: 'gizmo', body: null, reply_to: null, reactions: {} };
    assert.deepEqual(converse.watchedMessage(line(message)), message);
    for (const none of ['', 'x', 'null', '[]', '{"type":"presence"}', line(null), line({ body: 'hi' }), line({ id: null })])
        assert.equal(converse.watchedMessage(none), null, none);
    assert.throws(() => converse.watchedMessage(line({ id: 7 })), /message has no "id"/);
    assert.throws(
        () => converse.watchedMessage(line({ id: 'm1', body: 's3cret', nick: {} })),
        (e: Error) => /"nick" that isn't a string/.test(e.message) && !e.message.includes('s3cret'),
    );
});

test("the data of Herdr's event is checked, and may be missing", () => {
    const pane = { pane_id: 'p1', tab_id: 't2', workspace_id: 'w1', agent: null };
    assert.deepEqual(herdr.eventData(JSON.stringify({ data: { previous_pane_id: 'p0', pane } })), { previous_pane_id: 'p0', pane });
    assert.deepEqual(herdr.eventData('{}'), { pane: null });
    for (const [event, error] of [
        [null, /event is not an object/],
        [{ data: { pane_id: 7 } }, /event has a "pane_id" that isn't a string/],
        [{ data: { pane: { pane_id: 'p1' } } }, /pane has no "tab_id"/],
    ] as [unknown, RegExp][]) {
        assert.throws(() => herdr.eventData(JSON.stringify(event)), error);
    }
});

test('an account config that is malformed is unreadable, and its error does not quote it', () => {
    const config = join(dir, 'bender.json');
    const accounts = [{ name: 'bender', config }];
    for (const content of ['"s3cret"', '{"password":"s3cret","policy":{"rooms":["a@c.org",7]}}', '{"password":"s3cret"']) {
        writeFileSync(config, content);
        assert.throws(
            () => accountConfig('bender', accounts),
            (e: Error) => /converse config of bender/.test(e.message) && !e.message.includes('s3cret'),
        );
        assert.equal(accountRole({ room: 'a@c.org' }, 'bender', accounts), 'unreadable');
    }
});

test("converse's reason is read from a failed command only", () => {
    assert.equal(conditionOf(new CommandError('x', 1, '{"error":{"condition":"conflict"}}')), 'conflict');
    for (const e of [new CommandError('x', 1, 'no JSON'), new CommandError('x', 1), new CommandError('x', 1, '{"error":null}'), new Error('x'), null]) {
        assert.equal(conditionOf(e), null);
    }
});

test('an answer of the relay that is not one counts as none, and a bare refusal is still a refusal', async () => {
    const socket = join(dir, 'sock');
    let answer: string;
    const server = createServer((conn) => conn.on('data', () => conn.end(`${answer}\n`)));
    await new Promise<void>((r) => server.listen(socket, r));
    process.env.KRONIK_SOCKET = socket;
    try {
        const local = () => assert.fail('the relay took the request');
        for (answer of ['null', '[]', '{"result":1}', 'x']) await assert.rejects(request(socket, 'tab', {}), NoAnswerError, answer);
        answer = '{"ok":false}';
        await assert.rejects(viaRelay('tab', {}, local), (e) => e instanceof RelayError && e.exit === 1 && /refused the tab request/.test(e.message));
        for (const [method, bad, good] of [
            ['rename', {}, { label: 'x' }],
            ['tab', { label: 'x' }, { tab: 't1', label: 'x', account: null }],
            ['tabs', { tabs: [7] }, { tabs: ['x'] }],
            ['tab_details', { tabs: [{}] }, { tabs: [{ tab: 't1', label: 'x', own: true, agents: [] }] }],
        ] as ['rename' | 'tab' | 'tabs' | 'tab_details', object, object][]) {
            answer = JSON.stringify({ ok: true, result: good });
            assert.deepEqual(await viaRelay(method, {}, local), good);
            for (const result of [bad, null, undefined]) {
                answer = JSON.stringify({ ok: true, result });
                await assert.rejects(viaRelay(method, {}, local), /the relay's (result|tabs?) /, method);
            }
        }
    } finally {
        delete process.env.KRONIK_SOCKET;
        server.close();
    }
});
