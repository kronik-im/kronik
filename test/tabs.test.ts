import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'kronik-tabs-')));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
process.env.KRONIK_STATE_DIR = join(root, 'state');
process.env.KRONIK_CONFIG_DIR = join(root, 'config');
process.env.KRONIK_RUNTIME_DIR = join(root, 'run');

const { listen, unlisten } = await import('../dist/relay-socket.js');
const { answerRequest } = await import('../dist/relay.js');
const { writeState, recordFile } = await import('../dist/config.js');
const { startOf } = await import('../dist/processes.js');
const { accountConfig } = await import('../dist/converse.js');
const { repoOf } = await import('../dist/paths.js');

const kronik = fileURLToPath(new URL('../bin/kronik.js', import.meta.url));
// Without the user's own git config, which may sign commits, and without a
// GIT_DIR, which would have these commands write to that repo.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.org', ...args], {
        env: { ...gitEnv, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });

// Two repos, the first with a worktree outside it.
const [shop, wiki] = ['shop', 'wiki'].map((name) => {
    const dir = join(root, 'src', name);
    mkdirSync(join(dir, 'sub'), { recursive: true });
    git('-C', dir, 'init', '-q');
    git('-C', dir, 'commit', '-q', '--allow-empty', '-m', 'x');
    return dir;
});
const worktree = join(root, 'shop-wt');
git('-C', shop, 'worktree', 'add', '-q', worktree);

const bin = join(root, 'bin');
mkdirSync(bin);
const script = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env node\n${body}`);
    chmodSync(join(bin, name), 0o755);
};
const accounts = [
    ['test-tab-1', 'bender'],
    ['test-tab-2', 'marvin'],
    ['test-tab-3', 'gort'],
    ['test-tab-4', 'gizmo'],
].map(([name, nick]) => {
    const config = join(root, `${name}.json`);
    writeFileSync(config, JSON.stringify({ nick, mode: 'bot', policy: { rooms: ['test@muc.example.org'] } }));
    return { name, config, jid: `${name}@example.org` };
});
script('converse', `for (const a of ${JSON.stringify(accounts)}) console.log(JSON.stringify(a));\n`);

const workspaces = [
    { workspace_id: 'w1', label: 'Test' },
    { workspace_id: 'w2', label: 'Other' },
];
const tab = (id: string, label: string) => ({ tab_id: id, workspace_id: id.split(':')[0], label });
const pane = (id: string, tabId: string, rest: object) => ({ pane_id: id, tab_id: tabId, workspace_id: id.split(':')[0], title: 'secret title', ...rest });
const herdr = {
    'workspace list': { workspaces },
    'workspace get': { workspace: workspaces[0] },
    'pane get': { pane: pane('w1:p1', 'w1:t1', { agent: 'claude' }) },
    'tab list': {
        tabs: [tab('w1:t1', 'bender: PR 39'), tab('w1:t2', 'tab-4: #21/PR 24'), tab('w1:t3', 'gort: PR 40'), tab('w1:t4', 'notes'), tab('w2:t1', 'Not here')],
    },
    'pane process-info': { process_info: { shell_pid: 1, foreground_processes: [{ pid: 1 }] } },
    'pane list': {
        panes: [
            pane('w1:p1', 'w1:t1', { agent: 'claude', agent_status: 'working', cwd: worktree, foreground_cwd: wiki }),
            pane('w1:p6', 'w1:t1', { agent: 'codex', agent_status: 'done', cwd: shop }), // A split, with an agent of its own.
            pane('w1:p2', 'w1:t2', { cwd: shop }),
            pane('w1:p3', 'w1:t2', { agent: 'codex', agent_status: 'idle', cwd: join(wiki, 'sub') }),
            pane('w1:p4', 'w1:t3', { agent_status: 'unknown', cwd: shop }), // Its agent exited.
            pane('w1:p5', 'w1:t4', { cwd: shop }),
            pane('w2:p1', 'w2:t1', { agent: 'claude', agent_status: 'idle', cwd: shop }),
        ],
    },
};
const herdrSays = (answers: object) =>
    script(
        'herdr',
        `const r = ${JSON.stringify(answers)}[process.argv.slice(2, 4).join(' ')];\nif (!r) process.exit(1);\nconsole.log(JSON.stringify({ result: r }));\n`,
    );
herdrSays(herdr);

mkdirSync(process.env.KRONIK_CONFIG_DIR!, { recursive: true });
writeFileSync(join(process.env.KRONIK_CONFIG_DIR!, 'config.json'), JSON.stringify({ workspaces: { Test: { room: 'test@muc.example.org' } } }));
['w1:p1', 'w1:p3', 'w1:p4', 'w1:p6'].forEach((id, i) => writeState(recordFile('agents', id), { account: `test-tab-${i + 1}`, at: 1 }));

writeState(recordFile('labels', 'w1:p6'), 'gizmo: PR 41');
writeState(recordFile('labels', 'w1:p3'), 'zorp: PR 1'); // Of an agent that was there before.
const agents = {
    bender: { name: 'bender', account: 'test-tab-1', own: true, title: null, state: 'working', sandboxed: null, repo: shop },
    marvin: { name: 'marvin', account: 'test-tab-2', own: false, title: null, state: 'idle', sandboxed: null, repo: wiki },
    gort: { name: 'gort', account: 'test-tab-3', own: false, title: null, state: null, sandboxed: null, repo: null },
    gizmo: { name: 'gizmo', account: 'test-tab-4', own: false, title: 'gizmo: PR 41', state: 'done', sandboxed: null, repo: shop },
};
const tabsWith = ({ bender, marvin, gort, gizmo }: Record<string, object>) => [
    { tab: 'w1:t1', label: 'bender: PR 39', own: true, agents: [bender, gizmo] },
    { tab: 'w1:t2', label: 'tab-4: #21/PR 24', own: false, agents: [marvin] },
    { tab: 'w1:t3', label: 'gort: PR 40', own: false, agents: [gort] },
    { tab: 'w1:t4', label: 'notes', own: false, agents: [] },
];
const expected = tabsWith(agents);
const labels = expected.map((t) => `${t.label}\n`).join('');

const run = (args: string[], env: NodeJS.ProcessEnv) =>
    new Promise<{ stdout: string; stderr: string; status: number | null }>((resolve) => {
        const out = { stdout: '', stderr: '' };
        const child = spawn(process.execPath, [kronik, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', (d) => (out.stdout += d));
        child.stderr.on('data', (d) => (out.stderr += d));
        child.on('close', (status) => resolve({ ...out, status }));
    });
const lines = (text: string) =>
    text
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));

// What an agent in a sandbox has: the relay's socket, and no Herdr, converse or Kronik state.
const sandboxed = (socket: string) => ({
    PATH: process.env.PATH,
    HOME: join(root, 'nohome'),
    KRONIK_SOCKET: socket,
    HERDR_BIN_PATH: '/nonexistent/herdr',
    KRONIK_CONVERSE_BIN: '/nonexistent/converse',
});

test('kronik tabs --json lists the workspace through the relay, for an agent with only its socket', async () => {
    process.env.HERDR_BIN_PATH = join(bin, 'herdr');
    process.env.KRONIK_CONVERSE_BIN = join(bin, 'converse');
    const path = join(root, 'relay', 'sock');
    const server = await listen(path, (line) => answerRequest('test-tab-1', line));
    try {
        const r = await run(['tabs', '--json'], sandboxed(path));
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(lines(r.stdout), expected);
        assert.equal((await run(['tabs'], sandboxed(path))).stdout, labels, 'plain output stays');
    } finally {
        unlisten(server, path);
    }
});

// An agent that can reach Herdr itself.
const env = {
    ...process.env,
    KRONIK_SOCKET: '',
    CONVERSE_SOCKET: '',
    HERDR_ENV: '1',
    HERDR_BIN_PATH: join(bin, 'herdr'),
    KRONIK_CONVERSE_BIN: join(bin, 'converse'),
    HERDR_WORKSPACE_ID: 'w1',
    HERDR_PANE_ID: 'w1:p1',
};

test('kronik tabs --json gives the same without the relay', async () => {
    const r = await run(['tabs', '--json'], env);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(lines(r.stdout), expected);
    assert.equal((await run(['tabs'], env)).stdout, labels);
    assert.equal((await run(['tabs', '--jsn'], env)).status, 2);
});

const deadPid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));

test('an agent that is starting, or that Herdr cannot see, has the state unknown', async () => {
    const gort = async () => lines((await run(['tabs', '--json'], env)).stdout)[2].agents[0];
    const runs = recordFile('runs', 'test-tab-3');
    const busy = { process_info: { shell_pid: 1, foreground_processes: [{ pid: 2 }] } };
    try {
        writeState(runs, { since: Date.now(), pane: 'w1:p4', tab: 'w1:t3' });
        assert.deepEqual(await gort(), { ...agents.gort, state: 'unknown', sandboxed: null, repo: shop }, 'just launched');
        writeState(runs, { since: 1, pane: 'w1:p4', tab: 'w1:t3' });
        assert.deepEqual(await gort(), agents.gort, 'back at the prompt');
        herdrSays({ ...herdr, 'pane process-info': busy });
        assert.deepEqual(await gort(), { ...agents.gort, state: 'unknown', sandboxed: null, repo: shop }, 'hidden by its launcher');
        rmSync(join(process.env.KRONIK_STATE_DIR!, runs));
        // Started by hand with kronik sandbox, which became the process that is the agent.
        const record = recordFile('agents', 'w1:p4');
        writeState(record, { account: 'test-tab-3', at: 1, pid: process.pid, pidStart: startOf(process.pid) });
        assert.deepEqual(await gort(), { ...agents.gort, state: 'unknown', sandboxed: true, repo: shop }, 'started by hand, and hidden');
        writeState(record, { account: 'test-tab-3', at: 1, pid: deadPid });
        assert.deepEqual(await gort(), agents.gort, 'the user runs something where an agent exited');
    } finally {
        rmSync(join(process.env.KRONIK_STATE_DIR!, runs), { force: true });
        herdrSays(herdr);
    }
});

test('account configs that cannot be read cost only the names', async () => {
    script('denied', `console.error('converse: EACCES: permission denied, scandir');\nprocess.exit(1);\n`);
    const denied = { ...env, CONVERSE_SOCKET: '/nonexistent', CONVERSE_ACCOUNT: 'test-tab-1', KRONIK_CONVERSE_BIN: join(bin, 'denied') };
    let r = await run(['tabs', '--json'], denied);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
        lines(r.stdout),
        expected.map((t) => ({ ...t, agents: t.agents.map((a) => ({ ...a, name: null, title: null })) })),
    );

    const { config } = accounts[1];
    const good = readFileSync(config);
    writeFileSync(config, '{ "password": hunter2 }');
    try {
        r = await run(['tabs', '--json'], env);
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(lines(r.stdout), tabsWith({ ...agents, marvin: { ...agents.marvin, name: null } }));
        assert.throws(
            () => accountConfig('test-tab-2', accounts),
            (e: Error) => /not valid JSON/.test(e.message) && !e.message.includes('hunter'),
        );
    } finally {
        writeFileSync(config, good);
    }
});

test('the repo is read from the files, with no git run and nothing in them trusted', () => {
    // A git that leaves a trace, in case anything runs it.
    const trace = join(root, 'git-ran');
    script('git', `require('fs').writeFileSync(${JSON.stringify(trace)}, '');\n`);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
        assert.equal(repoOf(shop), shop);
        assert.equal(repoOf(join(shop, 'sub')), shop);
        assert.equal(repoOf(worktree), shop, 'a worktree is in the repo it was made from');
        assert.ok(!existsSync(trace));
    } finally {
        process.env.PATH = path;
        rmSync(join(bin, 'git'));
    }
    assert.equal(repoOf(root), null);
    assert.equal(repoOf(join(root, 'gone')), null);
    assert.equal(repoOf(undefined), null);

    mkdirSync(join(shop, 'sub', '.git'));
    assert.equal(repoOf(join(shop, 'sub')), null, 'an empty .git');

    const link = join(root, 'link');
    symlinkSync(wiki, link);
    assert.equal(repoOf(link), null, 'a link put in the place of the directory');

    // A worktree that claims a repo with no record of it.
    const forged = join(root, 'forged');
    mkdirSync(forged);
    writeFileSync(join(forged, '.git'), readFileSync(join(worktree, '.git')));
    assert.equal(repoOf(forged), null);

    // Files that never end, which would hang the relay.
    const gitdir = join(root, 'gitdir');
    mkdirSync(gitdir);
    writeFileSync(join(forged, '.git'), `gitdir: ${gitdir}\n`);
    execFileSync('mkfifo', [join(gitdir, 'commondir')]);
    assert.equal(repoOf(forged), null, 'a pipe');
    rmSync(join(gitdir, 'commondir'));
    symlinkSync('/dev/zero', join(gitdir, 'commondir'));
    assert.equal(repoOf(forged), null, 'a device');
    writeFileSync(join(forged, '.git'), `gitdir: ${gitdir}\n${' '.repeat(20_000)}`);
    assert.equal(repoOf(forged), null, 'too large');
});
