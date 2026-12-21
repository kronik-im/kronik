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

const { listen, unlisten } = await import('../src/relay-socket.js');
const { answerRequest } = await import('../src/relay.js');
const { writeState, recordFile } = await import('../src/config.js');
const { repoOf } = await import('../src/paths.js');

const kronik = fileURLToPath(new URL('../bin/kronik.js', import.meta.url));
// Without the user's own git config, which may sign commits.
const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.org', ...args], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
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
const script = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env node\n${body}`);
    chmodSync(join(bin, name), 0o755);
};
const accounts = [
    ['test-tab-1', 'bender'],
    ['test-tab-2', 'marvin'],
    ['test-tab-3', 'gort'],
].map(([name, nick]) => {
    const config = join(root, `${name}.json`);
    writeFileSync(config, JSON.stringify({ nick, policy: { rooms: ['test@muc.example.org'] } }));
    return { name, config, jid: `${name}@example.org` };
});
script('converse', `for (const a of ${JSON.stringify(accounts)}) console.log(JSON.stringify(a));\n`);

const workspaces = [
    { workspace_id: 'w1', label: 'Test' },
    { workspace_id: 'w2', label: 'Other' },
];
const tab = (id, label) => ({ tab_id: id, workspace_id: id.split(':')[0], label });
const pane = (id, tabId, rest) => ({ pane_id: id, tab_id: tabId, workspace_id: id.split(':')[0], title: 'secret title', ...rest });
const herdr = {
    'workspace list': { workspaces },
    'workspace get': { workspace: workspaces[0] },
    'tab list': {
        tabs: [tab('w1:t1', 'bender: PR 39'), tab('w1:t2', 'tab-4: #21/PR 24'), tab('w1:t3', 'gort: PR 40'), tab('w1:t4', 'notes'), tab('w2:t1', 'Not here')],
    },
    'pane list': {
        panes: [
            pane('w1:p1', 'w1:t1', { agent: 'claude', agent_status: 'working', cwd: worktree, foreground_cwd: wiki }),
            pane('w1:p2', 'w1:t2', { cwd: shop }),
            pane('w1:p3', 'w1:t2', { agent: 'codex', agent_status: 'idle', cwd: join(wiki, 'sub') }),
            pane('w1:p4', 'w1:t3', { agent_status: 'unknown', cwd: shop }), // Its agent exited.
            pane('w1:p5', 'w1:t4', { cwd: shop }),
            pane('w2:p1', 'w2:t1', { agent: 'claude', agent_status: 'idle', cwd: shop }),
        ],
    },
};
script(
    'herdr',
    `const r = ${JSON.stringify(herdr)}[process.argv.slice(2, 4).join(' ')];\nif (!r) process.exit(1);\nconsole.log(JSON.stringify({ result: r }));\n`,
);

mkdirSync(process.env.KRONIK_CONFIG_DIR, { recursive: true });
writeFileSync(join(process.env.KRONIK_CONFIG_DIR, 'config.json'), JSON.stringify({ workspaces: { Test: {} } }));
writeState('tabs-seeded.json', { at: 1 });
['w1:t1', 'w1:t2', 'w1:t3'].forEach((id, i) => writeState(recordFile('tabs', id), { account: `test-tab-${i + 1}`, at: 1 }));

const expected = [
    { tab: 'w1:t1', label: 'bender: PR 39', own: true, name: 'bender', account: 'test-tab-1', state: 'working', repo: shop },
    { tab: 'w1:t2', label: 'tab-4: #21/PR 24', own: false, name: 'marvin', account: 'test-tab-2', state: 'idle', repo: wiki },
    { tab: 'w1:t3', label: 'gort: PR 40', own: false, name: 'gort', account: 'test-tab-3', state: null, repo: null },
    { tab: 'w1:t4', label: 'notes', own: false, name: null, account: null, state: null, repo: null },
];
const labels = expected.map((t) => `${t.label}\n`).join('');

const run = (args, env) =>
    new Promise((resolve) => {
        const out = { stdout: '', stderr: '' };
        const child = spawn(process.execPath, [kronik, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', (d) => (out.stdout += d));
        child.stderr.on('data', (d) => (out.stderr += d));
        child.on('close', (status) => resolve({ ...out, status }));
    });
const lines = (text) => text.trim().split('\n').map((l) => JSON.parse(l));

// What an agent in a sandbox has: the relay's socket, and no Herdr, converse or Kronik state.
const sandboxed = (socket) => ({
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

test('kronik tabs --json gives the same without the relay', async () => {
    const env = {
        ...process.env,
        KRONIK_SOCKET: '',
        CONVERSE_SOCKET: '',
        HERDR_ENV: '1',
        HERDR_BIN_PATH: join(bin, 'herdr'),
        KRONIK_CONVERSE_BIN: join(bin, 'converse'),
        HERDR_WORKSPACE_ID: 'w1',
        HERDR_TAB_ID: 'w1:t1',
    };
    const r = await run(['tabs', '--json'], env);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(lines(r.stdout), expected);
    assert.equal((await run(['tabs'], env)).stdout, labels);
    assert.equal((await run(['tabs', '--jsn'], env)).status, 2);
});

test('with a relay from before the upgrade, kronik tabs --json says to restart it, and prints nothing', async () => {
    const path = join(root, 'old-relay', 'sock');
    const server = await listen(path, async (line) => {
        const { method } = JSON.parse(line);
        if (method === 'tabs') return { ok: true, result: { tabs: ['A'] } };
        return { ok: false, error: { exit: 2, message: `unknown method "${method}"` } };
    });
    try {
        const r = await run(['tabs', '--json'], sandboxed(path));
        assert.equal(r.status, 1);
        assert.equal(r.stdout, '');
        assert.match(r.stderr, /older version.*kronik relay stop/);
        assert.equal((await run(['tabs'], sandboxed(path))).stdout, 'A\n');
    } finally {
        unlisten(server, path);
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
