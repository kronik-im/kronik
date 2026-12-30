// Agents started with `kronik sandbox` outside Herdr, run as commands. Their
// backend is a stand-in that says what it was started with and then runs until
// it is killed, as an agent does. The stand-in herdr fails the test when an
// agent outside Herdr calls it at all.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'kronik-outside-')));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const kronik = new URL('../bin/kronik.js', import.meta.url).pathname;
const running = new Set<ChildProcess>();
const stop = async (child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL') => {
    running.delete(child);
    if (child.exitCode !== null || child.signalCode !== null) return;
    const gone = once(child, 'exit');
    child.kill(signal);
    await gone;
};
afterEach(async () => {
    await Promise.all([...running].map((child) => stop(child)));
});

const script = (path: string, body: string) => {
    writeFileSync(path, `#!${process.execPath}\n${body}`, { mode: 0o755 });
    return path;
};
const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=x', '-c', 'user.email=x@example.org', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
};

interface Pane {
    pane_id: string;
    tab_id: string;
    workspace_id: string;
    agent: string | null;
}
interface Started {
    child: ChildProcess;
    argv: string[];
    /** The name of the agent it became. */
    name: string;
    worktree?: string;
    stderr: string;
}

let n = 0;
/** The workspace "Test" with these agents, which lists the repo `repo`, and a Herdr that has the workspace too. */
function world(names = ['bender', 'gizmo', 'einstein']) {
    const home = join(root, `w${++n}`);
    const at = (...p: string[]) => join(home, ...p);
    for (const d of ['config', 'state', 'repo/sub', 'unlisted', 'started']) mkdirSync(at(d), { recursive: true });
    const room = (name: string) => `${name.toLowerCase()}@c.example.org`;
    writeFileSync(
        at('config/config.json'),
        JSON.stringify({ workspaces: { Test: { room: room('test'), dirs: [at('repo')] }, Other: { room: room('other'), dirs: [at('other')] } } }),
    );
    const accounts = [...names.map((name) => [name, 'test']), ['marvin', 'other']].map(([nick, ws]) => {
        writeFileSync(at(`${nick}.json`), JSON.stringify({ nick, mode: 'bot', policy: { rooms: [room(ws)] } }));
        return { name: nick, config: at(`${nick}.json`), jid: `${nick}@example.org` };
    });
    script(
        at('converse'),
        `require('fs').appendFileSync(${JSON.stringify(at('converse-calls'))}, process.argv.slice(2).join(' ') + '\\n');
        if (process.argv[2] === 'accounts') for (const a of ${JSON.stringify(accounts)}) console.log(JSON.stringify(a)); else process.exit(1);`,
    );
    // Only what is run in Herdr may call it. "down" is a Herdr that went away.
    script(
        at('herdr'),
        `const fs = require('fs');
        if (process.env.HERDR_ENV !== '1') { fs.appendFileSync(${JSON.stringify(at('herdr-calls'))}, process.argv.slice(2).join(' ') + '\\n'); process.exit(1); }
        const w = JSON.parse(fs.readFileSync(${JSON.stringify(at('herdr.json'))}, 'utf8'));
        if (w.down) process.exit(1);
        const [noun, verb, id] = process.argv.slice(2);
        const r = verb === 'list' ? { [noun + 's']: w[noun + 's'] }
            : verb === 'get' ? { [noun]: w[noun + 's'].find((x) => x[noun + '_id'] === id) }
            : { process_info: { shell_pid: 1, foreground_processes: [{ pid: 1 }] } };
        if (verb === 'get' && !r[noun]) process.exit(1);
        console.log(JSON.stringify({ result: r }));`,
    );
    const backend = script(
        at('backend'),
        `const fs = require('fs'); const f = ${JSON.stringify(at('started'))} + '/' + process.pid;
        fs.writeFileSync(f + '.tmp', JSON.stringify({ argv: process.argv.slice(2), name: process.env.SANDBOX_SHARED_OWN.split('/').at(-1), worktree: process.env.SANDBOX_WORKTREE }));
        fs.renameSync(f + '.tmp', f);
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);`,
    );
    git(at('repo'), 'init', '-q');
    git(at('repo'), 'commit', '-q', '--allow-empty', '-m', 'x');

    const setHerdr = ({ panes = {}, down = false }: { panes?: Record<string, string | null>; down?: boolean } = {}) => {
        const list: Pane[] = Object.entries(panes).map(([p, agent]) => ({ pane_id: `w1:${p}`, tab_id: `w1:t${p}`, workspace_id: 'w1', agent }));
        const tabs = list.map((p) => ({ tab_id: p.tab_id, workspace_id: 'w1', label: 'x' }));
        writeFileSync(at('herdr.json'), JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'Test' }], tabs, panes: list, down }));
    };
    setHerdr();
    const env = {
        PATH: process.env.PATH,
        HOME: home,
        HERDR_BIN_PATH: at('herdr'),
        KRONIK_SANDBOX_SCRIPT: backend,
        KRONIK_CONVERSE_BIN: at('converse'),
        KRONIK_CONFIG_DIR: at('config'),
        KRONIK_STATE_DIR: at('state'),
        KRONIK_RUNTIME_DIR: at('run'),
        XDG_STATE_HOME: at('xdg'),
    };
    interface Where {
        cwd?: string;
        /** The Herdr pane, if it is started in one. */
        pane?: string;
        env?: NodeJS.ProcessEnv;
    }
    /** `kronik sandbox`, until its agent runs or it has failed. */
    const attempt = async (
        args: string[],
        { cwd = at('repo'), pane, env: more = {} }: Where = {},
    ): Promise<Started | { status: number | null; stderr: string }> => {
        const child = spawn(process.execPath, [kronik, 'sandbox', ...args], {
            cwd,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: { ...env, ...(pane && { HERDR_ENV: '1', HERDR_PANE_ID: `w1:${pane}` }), ...more },
        });
        running.add(child);
        let stderr = '';
        child.stderr!.on('data', (d) => (stderr += d));
        let over = false;
        const closed = once(child, 'close').then(() => (over = true));
        const file = at('started', String(child.pid));
        while (!existsSync(file) && !over) await new Promise((r) => setTimeout(r, 20));
        if (existsSync(file)) return { child, stderr, ...JSON.parse(readFileSync(file, 'utf8')) };
        await closed;
        running.delete(child);
        return { status: child.exitCode, stderr };
    };
    return {
        at,
        setHerdr,
        start: async (args: string[], where?: Where): Promise<Started> => {
            const r = await attempt(args, where);
            if (!('child' in r)) throw new Error(`it didn't start: ${r.stderr}`);
            return r;
        },
        refused: async (args: string[], where?: Where) => {
            const r = await attempt(args, where);
            if ('child' in r) throw new Error(`it started as ${r.name}`);
            return r;
        },
        /** An event of Herdr's, as its plugin passes it on. */
        hook: (event: string, data = {}) => {
            // So that it starts no relay.
            writeFileSync(at('state/relay.pid'), String(process.pid));
            const r = spawnSync(process.execPath, [kronik, 'hook'], {
                encoding: 'utf8',
                env: { ...env, HERDR_ENV: '1', HERDR_PLUGIN_EVENT: event, HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data }) },
            });
            return r.stderr;
        },
        setState: (key: string, value: unknown) => {
            mkdirSync(join(at('state', key), '..'), { recursive: true });
            writeFileSync(at('state', `${key}.json`), JSON.stringify(value));
        },
        loggedOut: () =>
            readFileSync(at('converse-calls'), 'utf8')
                .split('\n')
                .filter((l) => l.startsWith('daemon stop')),
        noHerdr: () => assert.equal(existsSync(at('herdr-calls')) && readFileSync(at('herdr-calls'), 'utf8'), false, 'herdr was called'),
    };
}

test('each harness starts in the workspace that lists the directory, or the one --workspace names', async () => {
    const w = world();
    for (const harness of ['claude', 'codex', 'opencode']) {
        const { child, argv, name } = await w.start([harness, '--', '--resume'], { cwd: w.at('repo/sub') });
        assert.deepEqual([argv, name], [[harness, '--', '--resume'], 'bender']);
        await stop(child);
    }
    // The directory is the one the agent starts in.
    const elsewhere = await w.start(['claude', w.at('repo')], { cwd: w.at('unlisted') });
    assert.deepEqual([elsewhere.argv, elsewhere.name], [['claude', w.at('repo')], 'bender']);
    for (const option of [['--workspace', 'Other'], ['--workspace=Other']]) {
        const { child, argv, name } = await w.start(['claude', ...option, '--model', 'opus']);
        assert.deepEqual([argv, name], [['claude', '--model', 'opus'], 'marvin']);
        await stop(child);
    }
    // What follows the name is no directory, as with -w.
    for (const prompt of ['sub', 'fix src/x.js']) {
        const { child, argv } = await w.start(['claude', '--workspace', 'Test', prompt]);
        assert.deepEqual(argv, ['claude', w.at('repo'), prompt]);
        await stop(child);
    }
    assert.deepEqual((await w.start(['claude', '--workspace', 'Test', 'sub', '-w', 'spike'])).argv, [
        'claude',
        w.at('repo'),
        '--',
        'sub',
        '--worktree',
        'spike',
    ]);
    // After a --, it is the harness's own.
    assert.deepEqual((await w.start(['codex', '--', '--workspace', 'x'])).argv, ['codex', '--', '--workspace', 'x']);
    w.noHerdr();
});

test('where there is no workspace to start in, it says why, and in Herdr the pane settles it', async () => {
    const w = world();
    const unlisted = await w.refused(['claude'], { cwd: w.at('unlisted') });
    assert.equal(unlisted.status, 1);
    assert.match(unlisted.stderr, /no workspace lists .*\/unlisted/);
    assert.match((await w.refused(['claude', '--workspace', 'Nope'])).stderr, /there is no workspace "Nope"/);
    for (const args of [
        ['claude', '--workspace'],
        ['claude', '--workspace', '-w'],
        ['claude', '--workspace='],
    ]) {
        const r = await w.refused(args);
        assert.equal(r.status, 2);
        assert.match(r.stderr, /--workspace needs the name/);
    }
    for (const args of [
        ['--workspace', 'Test'],
        ['--workspace', 'Test', '-w', 'spike'],
        ['--', 'foo'],
    ]) {
        const noHarness = await w.refused(args);
        assert.equal(noHarness.status, 2);
        assert.match(noHarness.stderr, /usage: kronik sandbox/);
    }
    assert.match((await w.refused(['claude'], { env: { KRONIK_SOCKET: '/x' } })).stderr, /runs in a sandbox/);
    w.setHerdr({ panes: { p1: null } });
    const inHerdr = await w.refused(['claude', '--workspace', 'Test'], { pane: 'p1' });
    assert.equal(inHerdr.status, 2);
    assert.match(inHerdr.stderr, /--workspace is for a terminal outside Herdr/);
    w.noHerdr();
});

test('agents started at the same moment get different accounts, and with none left the next is refused', async () => {
    const w = world();
    const agents = await Promise.all([1, 2, 3].map(() => w.start(['claude'])));
    assert.deepEqual(agents.map((a) => a.name).sort(), ['bender', 'einstein', 'gizmo']);
    const { status, stderr } = await w.refused(['claude']);
    assert.equal(status, 3);
    assert.match(stderr, /no XMPP account of "Test" is free/);
    w.noHerdr();
});

test("-w is the worktree of the agent, and an agent's name starts it as that one unless it runs", async () => {
    const w = world();
    const bender = await w.start(['claude', '-w'], { cwd: w.at('repo/sub') });
    assert.deepEqual(bender.argv, ['claude', w.at('repo'), '--', '--worktree', 'bender']);
    assert.match(bender.stderr, /starting as bender, in the worktree bender/);
    const einstein = await w.start(['codex', '-w', 'einstein']);
    assert.deepEqual([einstein.name, einstein.worktree], ['einstein', 'einstein']);
    const refused = await w.refused(['claude', '-w', 'bender']);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /can't start as bender: .*has an agent running/);
    // Another name is only the worktree's.
    const spike = await w.start(['claude', '-w', 'spike']);
    assert.deepEqual([spike.name, spike.argv.at(-1)], ['gizmo', 'spike']);
    await stop(bender.child);
    assert.equal((await w.start(['claude', '-w', 'bender'])).name, 'bender');
    w.noHerdr();
});

test('the account of an agent that exited or was killed is free at once', async () => {
    const w = world(['bender']);
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
        const { child } = await w.start(['claude']);
        await w.refused(['claude']);
        await stop(child, signal);
        assert.equal((await w.start(['claude'])).name, 'bender', signal);
        await Promise.all([...running].map((c) => stop(c)));
    }
    w.noHerdr();
});

test('also when its pid is another process by now, in Herdr and outside it', { skip: process.platform !== 'linux' && 'Linux only' }, async () => {
    const w = world(['bender']);
    const reuse = async (child: ChildProcess) => {
        await stop(child);
        // As if the system had given this process the pid of that agent.
        const [file] = readdirSync(w.at('state/agents'));
        const text = readFileSync(w.at('state/agents', file), 'utf8');
        renameSync(w.at('state/agents', file), w.at('state/agents', file.replace(String(child.pid), String(process.pid))));
        writeFileSync(w.at('state/agents', file.replace(String(child.pid), String(process.pid))), text.replace(String(child.pid), String(process.pid)));
    };
    await reuse((await w.start(['claude'])).child);
    const again = await w.start(['claude', '-w', 'bender']);
    assert.equal(again.name, 'bender');
    await reuse(again.child);
    w.setHerdr({ panes: { p1: null } });
    assert.equal((await w.start(['claude'], { pane: 'p1' })).name, 'bender');
    w.noHerdr();
});

test('agents in Herdr and outside it never get the same account, whichever starts first', async () => {
    const w = world();
    w.setHerdr({ panes: { p1: null, p2: null } });
    assert.equal((await w.start(['claude'])).name, 'bender');
    assert.equal((await w.start(['claude'], { pane: 'p1' })).name, 'einstein');
    w.setHerdr({ panes: { p1: 'claude', p2: null } });
    assert.match((await w.refused(['claude', '-w', 'bender'], { pane: 'p2' })).stderr, /can't start as bender/);
    assert.match((await w.refused(['claude', '-w', 'einstein'])).stderr, /can't start as einstein/);
    assert.equal((await w.start(['claude'])).name, 'gizmo');
    assert.equal((await w.refused(['claude'], { pane: 'p2' })).status, 3);
    w.noHerdr();
});

test("outside Herdr, a pane's account is taken only when its agent is known to have gone", async () => {
    const w = world(['bender']);
    const old = Date.now() - 3_600_000;
    const pane = `agents/${encodeURIComponent('w1:p1')}`;
    const ended = spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' });
    // Started by hand in Herdr, just started, and started again after an exit.
    w.setState(pane, { account: 'bender', at: old });
    await w.refused(['claude']);
    w.setState(pane, { account: 'bender', at: Date.now(), pid: Number(ended.stdout) });
    await w.refused(['claude']);
    w.setState(pane, { account: 'bender', at: old, exited: true });
    w.setState('runs/bender', { since: old, pane: 'w1:p1', tab: 'w1:tp1' });
    await w.refused(['claude']);
    rmSync(w.at('state/runs'), { recursive: true });
    const { child } = await w.start(['claude']);
    await stop(child);
    // Its process has ended, as when Herdr went away with its panes.
    w.setState(pane, { account: 'bender', at: old, pid: Number(ended.stdout) });
    assert.equal((await w.start(['claude'])).name, 'bender');
    w.noHerdr();
});

test('a pane that closes, and a Herdr that restarts or goes away, leave an agent outside Herdr its account', async () => {
    const w = world(['bender', 'gizmo']);
    assert.equal((await w.start(['claude'])).name, 'bender');
    w.setHerdr({ panes: { p1: null, p2: null } });
    const inPane = await w.start(['claude'], { pane: 'p1' });
    assert.equal(inPane.name, 'gizmo');
    const keeps = async (why: string) => assert.match((await w.refused(['claude', '-w', 'bender'])).stderr, /can't start as bender/, why);
    await stop(inPane.child);
    w.setHerdr({ panes: { p2: null } });
    w.hook('pane.closed', { pane_id: 'w1:p1' });
    await keeps('a pane closed');
    // The hook did free the account of the pane.
    assert.deepEqual(w.loggedOut(), ['daemon stop --account gizmo']);
    w.hook('tab.closed', { tab_id: 'w1:tp1' });
    await keeps('a tab closed');
    const states: Parameters<typeof w.setHerdr>[0][] = [{ panes: { p2: null } }, { panes: {} }, { down: true }];
    for (const herdr of states) {
        w.setHerdr(herdr);
        w.hook('startup');
        await keeps(`Herdr started with ${JSON.stringify(herdr)}`);
    }
    w.setHerdr({ panes: { p2: null } });
    assert.equal((await w.start(['claude'], { pane: 'p2' })).name, 'gizmo');
    assert.deepEqual(w.loggedOut(), ['daemon stop --account gizmo']);
    w.noHerdr();
});

test('after a restart of Herdr, an agent started by hand in a pane it restored keeps the account', async () => {
    const w = world(['bender']);
    w.setHerdr({ panes: { p1: null } });
    const { child } = await w.start(['claude'], { pane: 'p1' });
    // Herdr went away with it, so no exit was noted, and has the pane again.
    await stop(child);
    w.hook('startup');
    w.setHerdr({ panes: { p1: 'claude' } });
    w.hook('pane.agent_detected', { pane_id: 'w1:p1' });
    // Past the time that an account just given is held.
    const file = w.at('state/agents', `${encodeURIComponent('w1:p1')}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), at: 1 }));
    assert.equal((await w.refused(['claude'])).status, 3);
    assert.match((await w.refused(['claude', '-w', 'bender'])).stderr, /can't start as bender/);
    w.noHerdr();
});
