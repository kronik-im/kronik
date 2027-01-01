// What Kronik knows of whether an agent is sandboxed, by the process it runs as.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'kronik-sandboxed-'));
const children: ChildProcess[] = [];
after(() => {
    for (const c of children) c.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
});
process.env.KRONIK_STATE_DIR = join(root, 'state');

const { assignAccount, holdAccount, noteExited, noteUnsandboxed, sandboxedIn, startAt } = await import('../dist/accounts.js');
const { readState, recordFile, writeState } = await import('../dist/config.js');
const { harnessAbove, processes, startOf } = await import('../dist/processes.js');

const kronik = fileURLToPath(new URL('../bin/kronik.js', import.meta.url));
const ROOM = 'test@muc.example.org';
const ws = { label: 'Test', room: ROOM };
const script = (name: string, body: string) => {
    const path = join(root, name);
    writeFileSync(path, `#!${process.execPath}\n${body}`);
    chmodSync(path, 0o755);
    return path;
};
const config = join(root, 'account.json');
writeFileSync(config, JSON.stringify({ mode: 'bot', nick: 'bender', policy: { rooms: [ROOM] } }));
const accounts = [{ name: 'a1', config, jid: 'a1@example.org' }];
const sleeper = () => {
    const child = spawn('sleep', ['60'], { stdio: 'ignore' });
    children.push(child);
    return child;
};
const record = (id: string) => readState<{ unsandboxedPid?: number; pid?: number } | null>(recordFile('agents', id), null);
const until = async (done: () => boolean) => {
    for (const end = Date.now() + 10_000; !done(); await new Promise((r) => setTimeout(r, 50))) assert.ok(Date.now() < end, 'timed out');
};

test('an agent is sandboxed while the process of `kronik sandbox` runs, and not known when it ended or is suspended', async () => {
    const child = sleeper();
    startAt('p1', { host: 'herdr', ws, accounts, pid: child.pid! });
    assert.equal(sandboxedIn('p1'), true);
    child.kill('SIGSTOP');
    await until(() => sandboxedIn('p1') === null);
    child.kill('SIGCONT');
    await until(() => sandboxedIn('p1') === true);
    child.kill('SIGKILL');
    await until(() => sandboxedIn('p1') === null);
    assert.equal(sandboxedIn('no-pane'), null);
});

test('an agent outside a sandbox is known by its process, from when that started', async () => {
    const child = sleeper();
    const record = (extra: object) =>
        writeState(recordFile('agents', 'p2'), { account: 'a1', at: Date.now(), unsandboxedPid: child.pid, unsandboxedStart: startOf(child.pid!), ...extra });
    record({});
    assert.equal(sandboxedIn('p2', { at: Date.now() + 1000 }), false);
    assert.equal(sandboxedIn('p2', { at: Date.now() - 60_000 }), null);
    assert.equal(sandboxedIn('p2', { at: NaN }), null);
    record({ pid: process.pid, pidStart: startOf(process.pid) });
    assert.equal(sandboxedIn('p2', { at: Date.now() + 1000 }), null, 'one of each: which one is in front is not known');
    record({ exited: true });
    assert.equal(sandboxedIn('p2', { at: Date.now() + 1000 }), null);
});

test('what is known stays while the agent runs, and goes with it', () => {
    const at = Date.now() - 10 * 60_000;
    const unsandboxedPid = process.pid;
    const unsandboxedStart = startOf(unsandboxedPid);
    const set = () => writeState(recordFile('agents', 'p3'), { account: 'a1', at, unsandboxedPid, unsandboxedStart });
    set();
    holdAccount('p3', 'a1');
    assignAccount('p3', { host: 'herdr', ws, accounts });
    assert.equal(record('p3')!.unsandboxedPid, unsandboxedPid);
    noteExited('p3');
    assert.equal(record('p3')!.unsandboxedPid, undefined);
    noteUnsandboxed('p3', 'a1', null);
    noteUnsandboxed('p3', 'a1', process.ppid);
    assert.equal(record('p3')!.unsandboxedPid, undefined, "a command typed at the pane's shell, or a shell Herdr can't name, says nothing");
});

test('an unsandboxed agent that runs `kronik sandbox` itself does not count as sandboxed, meanwhile or after', async () => {
    const [outer, inner] = [sleeper(), sleeper()];
    writeState(recordFile('agents', 'p4'), { account: 'a1', at: 1, unsandboxedPid: outer.pid, unsandboxedStart: startOf(outer.pid!) });
    startAt('p4', { host: 'herdr', ws, accounts, pid: inner.pid! });
    assert.equal(sandboxedIn('p4'), null);
    inner.kill('SIGKILL');
    await until(() => sandboxedIn('p4') === false);
});

test('a later process with the same pid says nothing of the agent', () => {
    const { pid } = process;
    const set = (extra: object) => writeState(recordFile('agents', 'p5'), { account: 'a1', at: Date.now(), ...extra });
    for (const start of ['another', undefined]) {
        set({ pid, pidStart: start });
        assert.equal(sandboxedIn('p5'), null);
        set({ unsandboxedPid: pid, unsandboxedStart: start });
        assert.equal(sandboxedIn('p5'), null);
    }
    set({ pid, pidStart: 'another', unsandboxedPid: pid, unsandboxedStart: 'another' });
    assignAccount('p5', { host: 'herdr', ws, accounts });
    assert.deepEqual(Object.keys(record('p5')!).sort(), ['account', 'at', 'host'], 'nor is it kept');
    assert.equal(startOf(pid), startOf(pid));
    assert.equal(startOf(2 ** 30), null);
});

test('neither the time zone nor the width of the terminal changes what ps says of a process', () => {
    const long = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', argv0: `/${'x'.repeat(200)}/claude` });
    children.push(long);
    const { TZ, COLUMNS } = process.env;
    const start = startOf(process.pid);
    try {
        process.env.TZ = 'Asia/Tokyo';
        process.env.COLUMNS = '20';
        assert.equal(startOf(process.pid), start);
        assert.equal(processes().get(long.pid!)?.program, 'claude');
    } finally {
        for (const [name, was] of Object.entries({ TZ, COLUMNS })) {
            if (was === undefined) delete process.env[name];
            else process.env[name] = was;
        }
    }
});

test('the harness a command descends from is the outermost under the shell of the pane, and no script', () => {
    const p = (parent: number, program: string) => ({ parent, stopped: false, since: 0, program });
    const all = new Map([
        [5, p(1, 'claude')], // Herdr itself, started by an agent.
        [10, p(5, 'zsh')],
        [20, p(10, 'claude')],
        [30, p(20, 'codex')],
        [31, p(30, 'node')],
        [40, p(10, 'bash')],
        [41, p(40, 'node')],
        [50, p(1, 'claude')],
    ]);
    assert.equal(harnessAbove(31, 10, all), 20);
    assert.equal(harnessAbove(41, 10, all), null, 'a launcher');
    assert.equal(harnessAbove(10, 10, all), null, 'typed at the shell');
    assert.equal(harnessAbove(31, 20, all), 20, 'in place of the shell');
    assert.equal(harnessAbove(50, 10, all), null, 'of another pane');
});

test(
    'a kronik command an agent runs notes that it is not sandboxed, unless it cannot write the state',
    { skip: process.getuid!() === 0 && 'as root' },
    async () => {
        const shellFile = join(root, 'shell');
        const pane = { pane_id: 'p9', tab_id: 't9', workspace_id: 'w1', agent: 'claude' };
        const tab = { tab_id: 't9', workspace_id: 'w1', label: 'x' };
        const workspace = { workspace_id: 'w1', label: 'Test' };
        const answers = {
            'pane get': { pane },
            'pane list': { panes: [pane] },
            'tab get': { tab },
            'tab list': { tabs: [tab] },
            'workspace get': { workspace },
            'workspace list': { workspaces: [workspace] },
        };
        const herdr = script(
            'herdr',
            `const verb = process.argv.slice(2, 4).join(' ');
        const shell = Number(require('fs').readFileSync(${JSON.stringify(shellFile)}, 'utf8'));
        const r = verb === 'pane process-info' ? { process_info: { shell_pid: shell, foreground_processes: [] } } : ${JSON.stringify(answers)}[verb];
        console.log(JSON.stringify({ result: r }));`,
        );
        const converse = script('converse', `if (process.argv[2] === 'accounts') console.log(${JSON.stringify(JSON.stringify(accounts[0]))});`);
        mkdirSync(join(root, 'config'));
        writeFileSync(join(root, 'config', 'config.json'), JSON.stringify({ workspaces: { Test: { room: ROOM } } }));
        const runAgent = async (state: string, name = 'claude', command = [kronik, 'name']) => {
            const env = {
                ...process.env,
                KRONIK_STATE_DIR: state,
                KRONIK_CONFIG_DIR: join(root, 'config'),
                HERDR_BIN_PATH: herdr,
                KRONIK_CONVERSE_BIN: converse,
                HERDR_ENV: '1',
                HERDR_PANE_ID: 'p9',
            };
            for (const name of ['KRONIK_SOCKET', 'CONVERSE_SOCKET', 'CONVERSE_ACCOUNT'] as const) delete (env as NodeJS.ProcessEnv)[name];
            // A shell, with an agent that runs one command and stays.
            const agent = `"$0" "$@"; echo done; sleep 60; :`;
            const shell = spawn('/bin/bash', ['-c', `read -r _; (exec -a ${name} /bin/bash -c '${agent}' "$0" "$@"); :`, process.execPath, ...command], {
                env,
                stdio: ['pipe', 'pipe', 'inherit'],
                detached: true,
            });
            let out = '';
            shell.stdout.on('data', (d) => (out += d));
            writeFileSync(shellFile, String(shell.pid));
            shell.stdin.end('\n');
            try {
                await until(() => out.includes('done'));
                const known = spawnSync(
                    process.execPath,
                    [
                        '--input-type=module',
                        '-e',
                        `import { sandboxedIn } from ${JSON.stringify(new URL('../dist/accounts.js', import.meta.url).href)}; console.log(sandboxedIn('p9'));`,
                    ],
                    { env, encoding: 'utf8' },
                );
                return { out, known: known.stdout.trim() };
            } finally {
                process.kill(-shell.pid!, 'SIGKILL');
            }
        };
        const open = join(root, 'state-open');
        assert.deepEqual(await runAgent(open), { out: 'bender\ndone\n', known: 'false' });
        assert.equal((await runAgent(join(root, 'state-version'), '/x/claude/versions/2.1.358')).known, 'false');
        const launched = await runAgent(join(root, 'state-launched'), 'webshop.sh');
        assert.deepEqual(launched, { out: 'bender\ndone\n', known: 'null' }, 'its launcher asked, before it starts the sandbox');
        // As `kronik sandbox` does, the first that this agent runs of Kronik.
        const agents = JSON.stringify(new URL('../dist/agents.js', import.meta.url).href);
        const hosts = JSON.stringify(new URL('../dist/herdr/host.js', import.meta.url).href);
        const start = `const { agentAt } = await import(${agents}); const { herdrHost } = await import(${hosts}); console.log(agentAt(herdrHost, 'p9', { assign: true, start: { pid: process.pid } }).nick);`;
        const nested = join(root, 'state-nested');
        assert.deepEqual(await runAgent(nested, 'claude', ['--input-type=module', '-e', start]), { out: 'bender\ndone\n', known: 'false' });
        assert.ok(JSON.parse(readFileSync(join(nested, 'agents', 'p9.json'), 'utf8')).pid, 'it was recorded as becoming the agent');
        // As in a sandbox: it can read what is there, and write nothing.
        const closed = join(root, 'state-closed');
        mkdirSync(join(closed, 'agents'), { recursive: true });
        writeFileSync(join(closed, 'agents', 'p9.json'), JSON.stringify({ account: 'a1', at: Date.now() }));
        for (const dir of [join(closed, 'agents'), closed]) chmodSync(dir, 0o500);
        try {
            assert.deepEqual(await runAgent(closed), { out: 'bender\ndone\n', known: 'null' });
        } finally {
            for (const dir of [closed, join(closed, 'agents')]) chmodSync(dir, 0o700);
        }
    },
);
