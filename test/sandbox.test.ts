import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    cpSync,
    mkdtempSync,
    mkdirSync,
    writeFileSync,
    readFileSync,
    chmodSync,
    statSync,
    symlinkSync,
    lstatSync,
    existsSync,
    readdirSync,
    realpathSync,
    rmSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeStatus } from '../dist/claude-status.js';
import { cliSkill } from '../dist/converse.js';
import { under } from '../dist/paths.js';
import { BWRAP_READ_ONLY } from '../dist/sandbox.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'kronik-sandbox-')));
// Node as on Linux, whatever this system is: elsewhere setup adds no sandbox block.
const onLinux = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'linux' })")}` };
const linuxOnly = process.platform !== 'linux' && 'Linux only';
const kronik = new URL('../bin/kronik.js', import.meta.url).pathname;
const bin = join(root, 'bin');
mkdirSync(bin);

const script = (path: string, body: string) => {
    writeFileSync(path, body);
    chmodSync(path, 0o755);
};

// Herdr with one workspace, "Test", whose pane p2, in tab t2, is this one.
const herdr = {
    'tab get w1:t2': { tab: { tab_id: 'w1:t2', workspace_id: 'w1', label: 'Something' } },
    'tab get w1:t3': { tab: { tab_id: 'w1:t3', workspace_id: 'w1', label: 'Notes' } },
    'tab get w2:t1': { tab: { tab_id: 'w2:t1', workspace_id: 'w2', label: '1.' } },
    'workspace get w1': { workspace: { workspace_id: 'w1', label: 'Test' } },
    'workspace get w2': { workspace: { workspace_id: 'w2', label: 'Other' } },
    'tab list': { tabs: [{ tab_id: 'w1:t2', workspace_id: 'w1', label: 'Something' }] },
    'pane get w1:p2': { pane: { pane_id: 'w1:p2', tab_id: 'w1:t2', workspace_id: 'w1' } },
    'pane get w1:p3': { pane: { pane_id: 'w1:p3', tab_id: 'w1:t3', workspace_id: 'w1' } },
    'pane get w2:p1': { pane: { pane_id: 'w2:p1', tab_id: 'w2:t1', workspace_id: 'w2' } },
    'pane list': { panes: [] },
    'workspace list': {
        workspaces: [
            { workspace_id: 'w1', label: 'Test' },
            { workspace_id: 'w2', label: 'Other' },
        ],
    },
};
script(
    join(bin, 'herdr'),
    `#!${process.execPath}\nconst r = ${JSON.stringify(herdr)}[process.argv.slice(2).join(' ')];\n` +
        `if (!r) process.exit(1);\nconsole.log(JSON.stringify({ result: r }));\n`,
);
const accountCfg = join(root, 'test-tab-2.json');
writeFileSync(accountCfg, JSON.stringify({ owner: 'me@example.org', mode: 'bot', nick: 'gizmo', policy: { rooms: ['test@muc.example.org'] } }));
// The CLI supplies the account list. Its installed client supplies the endpoint.
const restricted = join(root, 'converse-run', 'test-tab-2.restricted');
mkdirSync(restricted, { recursive: true });
script(
    join(bin, 'converse'),
    `#!/bin/sh\ncase "$1 $2" in\n` +
        `  "accounts --json") echo '${JSON.stringify({ name: 'test-tab-2', config: accountCfg, jid: 'test-tab-2@example.org' })}'; echo "$MORE_ACCOUNTS" ;;\n` +
        `  *) exit 1 ;;\nesac\n`,
);
const daemonModule = join(bin, 'node_modules/@converse/daemon');
mkdirSync(daemonModule, { recursive: true });
writeFileSync(join(daemonModule, 'package.json'), JSON.stringify({ type: 'module', exports: { './client': './client.js' } }));
writeFileSync(
    join(daemonModule, 'client.js'),
    `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export function loadConfig(env) {
        const conf = JSON.parse(readFileSync(env.FAKE_ACCOUNT_CONFIG || ${JSON.stringify(accountCfg)}, 'utf8'));
        const local = join(conf.restricted_dir || ${JSON.stringify(restricted)}, 'sock');
        return { access: conf.access, sockets: conf.restricted_socket ? { restricted_socket: conf.restricted_socket } : null,
                 paths: { restricted_socket: local } };
    }
    export function connect({ access, env }) {
        if (env.FAKE_DAEMON_FAIL) throw new Error('no server');
        if (env.FAKE_DAEMON_STARTED) writeFileSync(env.FAKE_DAEMON_STARTED, '');
        if (env.CONVERSE_ACCOUNT !== 'test-tab-2' || env.CONVERSE_SOCKET || access !== 'restricted') {
            throw new Error('expected to connect as the requested account with explicit restricted access');
        }
        const conf = loadConfig(env);
        return { socket_path: conf.sockets?.restricted_socket ?? conf.paths.restricted_socket,
                 hello: { access: env.FAKE_ENDPOINT_ACCESS || 'restricted' }, close() {} };
    }
`,
);
// Daemon logs: this tab's, a teammate's, and another workspace's.
const xdgState = join(root, 'xdg-state');
for (const name of ['test-tab-2', 'test-tab-3', 'other-tab-1', 'test-yoda', 'test-admin']) {
    mkdirSync(join(xdgState, 'converse/accounts', name), { recursive: true });
    writeFileSync(join(xdgState, 'converse/accounts', name, 'daemon.log'), '');
}
const home = join(root, 'home');
mkdirSync(home);
// A stand-in agent-sandbox.sh that records what it was started with.
const record = join(root, 'record.json');
const standIn = join(root, 'agent-sandbox.sh');
script(
    standIn,
    `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\n`,
);
// A config dir of its own, so no test changes another's.
const newConfig = (cfg: unknown) => {
    const dir = mkdtempSync(join(root, 'config-'));
    writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg));
    return dir;
};
const config = newConfig({ workspaces: { Test: { room: 'test@muc.example.org' } } });

const state = join(root, 'state');
const shared = join(state, 'shared', 'test');
const pkg = new URL('..', import.meta.url).pathname.replace(/\/$/, '');

const baseEnv = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    XDG_STATE_HOME: xdgState,
    KRONIK_SANDBOX_SCRIPT: standIn,
    HERDR_ENV: '1',
    HERDR_BIN_PATH: join(bin, 'herdr'),
    HERDR_PANE_ID: 'w1:p2',
    KRONIK_CONVERSE_BIN: join(bin, 'converse'),
    KRONIK_CONFIG_DIR: config,
    KRONIK_STATE_DIR: state,
    KRONIK_RUNTIME_DIR: join(root, 'run'),
};
const run = (args: string[], env: NodeJS.ProcessEnv = {}, cwd?: string) => {
    const r = spawnSync(process.execPath, [kronik, 'sandbox', ...args], { encoding: 'utf8', cwd, env: { ...baseEnv, ...env } });
    const got = r.status === 0 ? JSON.parse(readFileSync(record, 'utf8')) : null;
    return { ...r, got };
};

test("an agent can read the log of a teammate, not that of the user's own account", () => {
    const account = (name: string, cfg: object) => {
        const file = join(root, `${name}.json`);
        writeFileSync(file, JSON.stringify(cfg));
        return JSON.stringify({ name, config: file, jid: `${name}@example.org` });
    };
    const more = [
        account('test-yoda', { mode: 'bot', nick: 'yoda', policy: { rooms: ['test@muc.example.org'] } }),
        account('test-admin', { mode: 'as_user', nick: 'admin', policy: { rooms: ['test@muc.example.org'] } }),
    ];
    const { status, stderr, got } = run(['claude'], { MORE_ACCOUNTS: more.join('\n') });
    assert.equal(status, 0, stderr);
    assert.ok(got.env.RO_BINDS.includes('accounts/test-yoda/daemon.log'));
    assert.ok(!got.env.RO_BINDS.includes('test-admin'));
});

test('kronik sandbox starts the agent with its account, the relay and the shared dir, never Herdr', () => {
    const { status, stderr, got } = run(['claude', '--', '--resume'], {
        ALLOW_HERDR: '1',
        CONVERSE_ROOM: 'stale@muc.example.org',
        CONVERSE_LOG: '/stale.log',
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(got.argv, ['claude', '--', '--resume']);
    const e = got.env;
    assert.equal(e.CONVERSE_ACCOUNT, 'test-tab-2');
    assert.equal(e.CONVERSE_SOCKET, join(restricted, 'sock'));
    assert.equal(e.CONVERSE_ROOM, 'test@muc.example.org');
    assert.equal(e.CONVERSE_OWNER, 'me@example.org');
    assert.equal(e.CONVERSE_LOG, join(xdgState, 'converse/accounts/test-tab-2/daemon.log'));
    assert.equal(e.KRONIK_SOCKET, join(root, 'run', 'test-tab-2', 'sock'));
    assert.equal(statSync(join(root, 'run', 'test-tab-2')).mode & 0o777, 0o700);
    assert.equal(e.KRONIK_CONFIG_DIR, config);
    assert.equal(e.ALLOW_HERDR, undefined);
    const ro = e.RO_BINDS.split(':');
    for (const p of [restricted, pkg, config, join(root, 'run', 'test-tab-2')]) {
        assert.ok(ro.includes(p), `${p} isn't in RO_BINDS: ${e.RO_BINDS}`);
    }
    assert.ok(!e.RO_BINDS.includes('other-tab-1'), "another workspace's log is mounted");
    assert.ok(e.EXTRA_PATH.split(':').includes(bin), 'the converse and kronik commands are not on the sandbox PATH');
    assert.equal(e.REF_DIRS, shared);
    assert.equal(e.RW_DIRS, join(shared, 'gizmo'));
    assert.equal(e.SANDBOX_SHARED_OWN, join(shared, 'gizmo'));
    assert.match(e.SANDBOX_NOTE_EXTRA, new RegExp(`write them under ${join(shared, 'gizmo')}`));
    const passed = e.PASS_ENV.split(' ');
    for (const name of ['CONVERSE_SOCKET', 'CONVERSE_ACCOUNT', 'CONVERSE_LOG', 'KRONIK_SOCKET', 'KRONIK_CONFIG_DIR', 'SANDBOX_SHARED', 'SANDBOX_SHARED_OWN']) {
        assert.ok(passed.includes(name), `${name} isn't passed in`);
    }
});

test('the note says Herdr is out of reach on purpose, and names the kronik commands if the agent has them', () => {
    const without = run(['claude']);
    assert.equal(without.status, 0, without.stderr);
    assert.match(without.stderr, /kronik isn't on PATH/);
    assert.match(without.got.env.SANDBOX_NOTE_EXTRA, /Herdr's socket is not mounted, on purpose/);
    assert.doesNotMatch(without.got.env.SANDBOX_NOTE_EXTRA, /`kronik /);
    const dir = mkdtempSync(join(root, 'kronik-bin-'));
    symlinkSync(kronik, join(dir, 'kronik'));
    const { status, stderr, got } = run(['claude'], { PATH: `${dir}:${bin}:/usr/bin:/bin` });
    assert.equal(status, 0, stderr);
    assert.match(got.env.SANDBOX_NOTE_EXTRA, /Herdr's socket is not mounted, on purpose/);
    for (const command of ['rename', 'tab', 'tabs', 'handoff']) {
        assert.ok(got.env.SANDBOX_NOTE_EXTRA.includes(`\`kronik ${command}\``), `the note doesn't name kronik ${command}`);
    }
});

test('an agent handed off to another repo starts only where Kronik said, not through a link put there since', () => {
    const repo = join(root, 'start-repo');
    const elsewhere = join(root, 'start-elsewhere');
    mkdirSync(repo);
    mkdirSync(elsewhere);
    const ok = run(['claude'], { KRONIK_START_DIR: repo }, repo);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.got.env.KRONIK_START_DIR, undefined);
    assert.equal(ok.got.env.SANDBOX_PINNED, repo);
    rmSync(repo, { recursive: true });
    symlinkSync(elsewhere, repo);
    const swapped = run(['claude'], { KRONIK_START_DIR: repo }, repo);
    assert.notEqual(swapped.status, 0);
    assert.match(swapped.stderr, /was to start in .*start-repo, but it is in .*start-elsewhere/);
});

test('nor through a link put there while it starts', { skip: linuxOnly }, () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: {} } } });
    const src = join(home, 'race');
    const priv = join(home, 'race-private');
    const repo = join(src, 'app');
    for (const d of [repo, join(priv, 'x')]) mkdirSync(join(d, '.git/hooks'), { recursive: true });
    const env = { KRONIK_CONFIG_DIR: cfg, KRONIK_START_DIR: repo };
    const ok = run(['claude'], env, repo);
    assert.equal(ok.got.env.SANDBOX_PINNED, [repo, join(repo, '.git'), src].join('\n'));
    assert.equal(ok.got.env.PROJECT_ROOT, src);
    // Swapped by the first call of herdr, after the first check.
    const swapping = join(root, 'herdr-swapping');
    script(swapping, `#!/bin/sh\n[ -L ${repo} ] || { mv ${repo} ${repo}-old && ln -s ${join(priv, 'x')} ${repo}; }\nexec ${join(bin, 'herdr')} "$@"\n`);
    const r = run(['claude'], { ...env, HERDR_BIN_PATH: swapping }, repo);
    // What the backend gets names nothing private, and it refuses the rest.
    assert.ok(!(r.got && JSON.stringify([r.got.env.PROJECT_ROOT, r.got.env.RW_DIRS, r.got.env.RO_BINDS]).includes(priv)), r.stderr);
    for (const backend of ['srt', 'bwrap']) {
        rmSync(repo);
        cpSync(`${repo}-old`, repo, { recursive: true });
        rmSync(`${repo}-old`, { recursive: true });
        const real = run(['claude'], { ...env, HERDR_BIN_PATH: swapping, KRONIK_SANDBOX_SCRIPT: '', SANDBOX_BACKEND: backend }, repo);
        assert.notEqual(real.status, 0);
        assert.match(real.stderr, /has moved/, backend);
    }
    // Nor does the Docker proxy get it to bind from.
    const daemon = join(root, 'race-daemon.sock');
    const listening = spawnSync(process.execPath, [
        '-e',
        `require('net').createServer().listen(${JSON.stringify(daemon)}, () => process.kill(process.pid, 'SIGKILL'))`,
    ]);
    assert.ok(existsSync(daemon), String(listening.stderr));
    const restore = () => {
        rmSync(repo);
        cpSync(`${repo}-old`, repo, { recursive: true });
        rmSync(`${repo}-old`, { recursive: true });
    };
    for (const start of [repo, undefined]) {
        restore();
        const docker = run(['claude'], { ...env, KRONIK_START_DIR: start, ALLOW_DOCKER: '1', DOCKER_SOCK: daemon, HERDR_BIN_PATH: swapping }, repo);
        assert.notEqual(docker.status, 0);
        assert.match(docker.stderr, /something else is there now/);
    }
});

test('nor when bwrap finds another directory there than the checks did', (t) => {
    const real = ['agent-bwrap', 'bwrap'].find(
        (b) => spawnSync(b, ['--ro-bind', '/', '/', '--unshare-user', '--unshare-pid', '--proc', '/proc', 'true']).status === 0,
    );
    if (!real) return t.skip(linuxOnly || 'bwrap is missing or may not make user namespaces');
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: {} } } });
    // A checkout and a linked worktree, with a space in the path as mountinfo escapes it.
    const repo = join(home, 'mount race', 'app');
    const other = join(home, 'mount-private');
    const tree = join(home, 'mount race', 'tree');
    const git = (...args: string[]) => {
        const r = spawnSync('git', ['-C', repo, '-c', 'user.name=x', '-c', 'user.email=x@example.org', '-c', 'commit.gpgsign=false', ...args], {
            encoding: 'utf8',
        });
        assert.equal(r.status, 0, r.stderr);
    };
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(other, '.git/hooks'), { recursive: true });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'x');
    git('worktree', 'add', '-q', tree);
    const apps = mkdtempSync(join(root, 'apps-'));
    script(join(apps, 'claude'), '#!/bin/sh\necho "started in $PWD"\n');
    // bwrap, with the path in the file `from` mounted from `other`, as if swapped just before.
    const fromFile = join(root, 'bwrap-from');
    const wrapper = join(root, 'bwrap-swapped');
    script(
        wrapper,
        `#!/usr/bin/env node\nconst a = process.argv.slice(2);\n` +
            `const from = require('fs').readFileSync(${JSON.stringify(fromFile)}, 'utf8');\n` +
            `a.forEach((x, i) => { if (/^--(ro-)?bind$/.test(x) && a[i + 1] === from) a[i + 1] = ${JSON.stringify(other)}; });\n` +
            `process.exit(require('child_process').spawnSync(${JSON.stringify(real)}, a, { stdio: 'inherit' }).status ?? 1);\n`,
    );
    for (const backend of ['srt', 'bwrap']) {
        const start = (dir: string, from = '') => {
            writeFileSync(fromFile, from);
            return spawnSync(process.execPath, [kronik, 'sandbox', 'claude'], {
                encoding: 'utf8',
                cwd: dir,
                env: {
                    PATH: `${apps}:${bin}:${process.env.PATH}`,
                    HOME: home,
                    TMPDIR: root,
                    XDG_STATE_HOME: xdgState,
                    NO_NODE: '1',
                    NO_PLAYWRIGHT: '1',
                    HERDR_ENV: '1',
                    HERDR_BIN_PATH: join(bin, 'herdr'),
                    HERDR_PANE_ID: 'w1:p2',
                    KRONIK_CONVERSE_BIN: join(bin, 'converse'),
                    KRONIK_CONFIG_DIR: cfg,
                    KRONIK_STATE_DIR: state,
                    KRONIK_RUNTIME_DIR: join(root, 'run'),
                    SANDBOX_BACKEND: backend,
                    KRONIK_START_DIR: dir,
                    BWRAP_BIN: wrapper,
                },
            });
        };
        for (const dir of [repo, tree]) {
            const ok = start(dir);
            assert.equal(ok.status, 0, `${backend}: ${ok.stderr}`);
            assert.match(ok.stdout, new RegExp(`started in ${dir}`));
        }
        const hooks = join(repo, '.git/hooks');
        const cases = [
            [repo, repo],
            [tree, tree],
            [tree, join(repo, '.git')],
            [repo, join(home, 'mount race')],
        ];
        // Only srt mounts the hooks.
        if (backend === 'srt') cases.push([repo, hooks], [tree, hooks]);
        for (const [dir, from] of cases) {
            const swapped = start(dir, from);
            assert.notEqual(swapped.status, 0, `${backend} started with ${from} swapped`);
            assert.doesNotMatch(swapped.stdout, /started in/);
            // For the others, bwrap may fail by itself: what they hold differs.
            if (from === repo || from === hooks) assert.match(swapped.stderr, /has moved while the sandbox started/, backend);
        }
    }
});

test("the user's own settings reach agent-sandbox.sh, with Kronik's added after them", () => {
    const { status, stderr, got } = run(['codex'], {
        RW_DIRS: '/a /b',
        RO_BINDS: '/ro',
        PASS_ENV: 'MY_KEY',
        EXTRA_PATH: '/opt/bin',
        ALLOW_SSH: '1',
        PROJECT_ROOT: '/src',
    });
    assert.equal(status, 0, stderr);
    assert.deepEqual(got.argv, ['codex']);
    assert.equal(got.env.RW_DIRS, `/a /b ${join(shared, 'gizmo')}`);
    assert.match(got.env.RO_BINDS, /^\/ro:/);
    assert.match(got.env.PASS_ENV, /^MY_KEY /);
    assert.match(got.env.EXTRA_PATH, /^\/opt\/bin:/);
    assert.equal(got.env.ALLOW_SSH, '1');
    assert.equal(got.env.PROJECT_ROOT, '/src');
});

test('a daemon that does not start leaves the agent without XMPP, and says so', () => {
    const { status, stderr, got } = run(['claude'], { FAKE_DAEMON_FAIL: '1' });
    assert.equal(status, 0, stderr);
    assert.match(stderr, /no restricted Converse connection for test-tab-2 \(no server\), so the agent gets no XMPP/);
    assert.equal(got.env.CONVERSE_SOCKET, undefined);
    assert.ok(!got.env.RO_BINDS.split(':').includes(restricted));
    assert.equal(got.env.KRONIK_SOCKET, join(root, 'run', 'test-tab-2', 'sock'));
});

test('the bundled agent-sandbox.sh gets the grants as bwrap mounts', { skip: linuxOnly }, () => {
    const fakeBwrap = join(root, 'fake-bwrap');
    const args = join(root, 'bwrap-args');
    script(fakeBwrap, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(args)}\n`);
    script(join(bin, 'claude'), '#!/bin/sh\nexit 0\n');
    const workspace = mkdtempSync(join(root, 'ws-'));
    const r = spawnSync(process.execPath, [kronik, 'sandbox', 'claude', workspace], {
        encoding: 'utf8',
        env: {
            PATH: `${bin}:/usr/bin:/bin`,
            HOME: home,
            XDG_STATE_HOME: xdgState,
            HERDR_ENV: '1',
            HERDR_BIN_PATH: join(bin, 'herdr'),
            HERDR_PANE_ID: 'w1:p2',
            KRONIK_CONVERSE_BIN: join(bin, 'converse'),
            KRONIK_CONFIG_DIR: config,
            KRONIK_STATE_DIR: state,
            KRONIK_RUNTIME_DIR: join(root, 'run'),
            BWRAP_BIN: fakeBwrap,
            SANDBOX_BACKEND: 'bwrap',
            TMPDIR: root,
            NO_NODE: '1',
            NO_NPM_GLOBAL: '1',
        },
    });
    assert.equal(r.status, 0, r.stderr);
    const out = readFileSync(args, 'utf8').split('\n');
    const has = (...seq: string[]) => out.some((_, i) => seq.every((x, k) => out[i + k] === x));
    assert.ok(has('--ro-bind', restricted, restricted), 'the restricted socket dir is not mounted read-only');
    assert.ok(has('--ro-bind', shared, shared), 'the shared dir is not mounted read-only');
    assert.ok(has('--bind', join(shared, 'gizmo'), join(shared, 'gizmo')), "the agent's part of the shared dir is not writable");
    assert.ok(has('--setenv', 'CONVERSE_SOCKET', join(restricted, 'sock')));
    assert.ok(has('--setenv', 'KRONIK_SOCKET', join(root, 'run', 'test-tab-2', 'sock')));
    assert.ok(!out.includes('HERDR_SOCKET_PATH'));
});

test("the srt backend, the default, gives a real sandbox Kronik's grants and nothing of Herdr's", (t) => {
    if (
        spawnSync('agent-bwrap', ['--ro-bind', '/', '/', 'true']).status !== 0 &&
        spawnSync('bwrap', ['--unshare-user', '--ro-bind', '/', '/', 'true']).status !== 0
    ) {
        return t.skip(linuxOnly || 'bwrap is missing or may not make user namespaces');
    }
    const workspace = mkdtempSync(join(root, 'ws-'));
    const apps = mkdtempSync(join(root, 'apps-'));
    script(
        join(apps, 'claude'),
        `#!/bin/sh
env
for p in "$SANDBOX_SHARED_OWN" "$SANDBOX_SHARED" "$KRONIK_CONFIG_DIR" ${JSON.stringify(restricted)} ${JSON.stringify(pkg)} .; do
    if (: > "$p/probe") 2>/dev/null; then echo "W $p"; else echo "- $p"; fi
done
[ -e "$HERDR" ] && echo herdr is there
command -v converse
`,
    );
    const socket = join(root, 'herdr.sock');
    writeFileSync(socket, '');
    const { status, stderr, stdout } = spawnSync(process.execPath, [kronik, 'sandbox', 'claude', workspace], {
        encoding: 'utf8',
        env: {
            PATH: `${apps}:${bin}:${process.env.PATH}`,
            HOME: home,
            XDG_STATE_HOME: xdgState,
            HERDR_ENV: '1',
            HERDR_BIN_PATH: join(bin, 'herdr'),
            HERDR_PANE_ID: 'w1:p2',
            HERDR_SOCKET_PATH: socket,
            HERDR: socket,
            PASS_ENV: 'HERDR',
            KRONIK_CONVERSE_BIN: join(bin, 'converse'),
            KRONIK_CONFIG_DIR: config,
            KRONIK_STATE_DIR: state,
            KRONIK_RUNTIME_DIR: join(root, 'run'),
            TMPDIR: root,
            NO_PLAYWRIGHT: '1',
        },
    });
    assert.equal(status, 0, stderr);
    const lines = stdout.split('\n');
    const own = join(shared, 'gizmo');
    for (const line of [
        `W ${own}`,
        `- ${shared}`,
        `- ${config}`,
        `- ${restricted}`,
        `- ${pkg}`,
        'W .',
        join(bin, 'converse'),
        `CONVERSE_SOCKET=${join(restricted, 'sock')}`,
    ]) {
        assert.ok(lines.includes(line), `"${line}" is missing from:\n${stdout}`);
    }
    assert.doesNotMatch(stdout, /^HERDR_(?!AGENT)|herdr is there/m);
    rmSync(join(own, 'probe'));
});

test("the backend is the block's, the workspace's before the top one's, and the caller's before both", () => {
    const backend = (cfg: object, env = {}) => {
        // Through a stand-in Node and script, which show what would be started.
        const r = spawnSync(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `
            import { sandboxCommand } from ${JSON.stringify(new URL('../dist/sandbox.js', import.meta.url).href)};
            try { const c = await sandboxCommand(['codex']); console.log(c.argv.slice(0, -1).at(-1).split('/').at(-1), c.env.HERDR_AGENT); } catch (e) { console.log(e.message); }`,
            ],
            {
                encoding: 'utf8',
                env: {
                    PATH: `${bin}:/usr/bin:/bin`,
                    HOME: home,
                    XDG_STATE_HOME: xdgState,
                    HERDR_ENV: '1',
                    HERDR_BIN_PATH: join(bin, 'herdr'),
                    HERDR_PANE_ID: 'w1:p2',
                    KRONIK_CONVERSE_BIN: join(bin, 'converse'),
                    KRONIK_CONFIG_DIR: newConfig(cfg),
                    KRONIK_STATE_DIR: state,
                    KRONIK_RUNTIME_DIR: join(root, 'run'),
                    ...onLinux,
                    ...env,
                },
            },
        );
        return r.stdout.trim();
    };
    assert.equal(backend({ workspaces: { Test: { room: 'test@muc.example.org' } } }), 'launch.js codex');
    const top = { sandbox: { backend: 'bwrap' }, workspaces: { Test: { room: 'test@muc.example.org' } } };
    assert.equal(backend(top), 'agent-sandbox.sh codex');
    assert.equal(backend({ ...top, workspaces: { Test: { room: 'test@muc.example.org', sandbox: { backend: 'srt' } } } }), 'launch.js codex');
    assert.equal(backend(top, { SANDBOX_BACKEND: 'srt' }), 'launch.js codex');
    assert.match(
        backend({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { backend: 'vm' } } } }),
        /"sandbox.backend" of workspace "Test" must be srt or bwrap/,
    );
    assert.match(backend(top, { SANDBOX_BACKEND: 'vm' }), /SANDBOX_BACKEND must be srt or bwrap/);
});

test('outside a Kronik workspace it says why and exits non-zero', () => {
    const cases = [
        [{ HERDR_PANE_ID: 'w2:p1' }, /isn't set up for workspace "Other"/],
        [{ HERDR_ENV: '' }, /not in a Herdr pane/],
    ] as const;
    for (const [env, why] of cases) {
        const { status, stderr } = run(['claude'], env);
        assert.equal(status, 1, stderr);
        assert.match(stderr, why);
    }
    // No converse account for the tab.
    const { status, stderr } = run(['claude'], { KRONIK_CONFIG_DIR: newConfig({ workspaces: { Test: { room: 'empty@muc.example.org' } } }) });
    assert.equal(status, 3);
    assert.match(stderr, /workspace "Test" has no agents' accounts in empty@muc/);
    assert.equal(run([]).status, 2);
});

// A repo with a linked worktree, as Claude's --worktree makes them.
const projects = join(home, 'projects');
const repo = join(projects, 'app');
const worktree = join(repo, '.claude/worktrees/tab-2');
const gitDir = (dir: string) => {
    for (const d of ['objects', 'refs']) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/master\n');
};
gitDir(join(repo, '.git'));
mkdirSync(join(repo, '.git/worktrees/tab-2'), { recursive: true });
mkdirSync(worktree, { recursive: true });
writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git/worktrees/tab-2')}\n`);
writeFileSync(join(repo, '.git/worktrees/tab-2/commondir'), '../..\n');
writeFileSync(join(repo, '.git/worktrees/tab-2/gitdir'), `${join(worktree, '.git')}\n`);
mkdirSync(join(root, 'notes'));
mkdirSync(join(root, 'aws'));

test("the workspace's sandbox block sets up its agents, with the top block's added", () => {
    const cfg = newConfig({
        sandbox: { allow: ['gui', 'ssh'], ref_dirs: ['~/bin'], rw_dirs: [join(root, 'notes')], env: { GUI_X11: '1', NO_PLAYWRIGHT: '1' } },
        workspaces: { Test: { room: 'test@muc.example.org', sandbox: { allow: ['ssh'], rw_dirs: [join(root, 'aws')], env: { NO_PLAYWRIGHT: '0' } } } },
    });
    const { status, stderr, got } = run(['claude', '--resume'], { KRONIK_CONFIG_DIR: cfg, ALLOW_GUI: '0', RW_DIRS: '/mine' }, worktree);
    assert.equal(status, 0, stderr);
    assert.deepEqual(got.argv, ['claude', '--resume']);
    const e = got.env;
    assert.equal(e.ALLOW_GUI, '0', "the caller's own setting goes first");
    assert.equal(e.ALLOW_SSH, '1');
    assert.equal(e.GUI_X11, '1');
    assert.equal(e.NO_PLAYWRIGHT, '0', "the workspace's env replaces the top one's");
    assert.equal(e.PROJECT_ROOT, projects, "the main checkout's parent");
    assert.equal(e.REF_DIRS, `${join(home, 'bin')} ${shared}`);
    // The config's, the worktree's git dir, the caller's, then Kronik's.
    assert.equal(e.RW_DIRS, `${join(root, 'notes')} ${join(root, 'aws')} ${join(repo, '.git')} /mine ${join(shared, 'gizmo')}`);
});

test('shared memory follows the repository across worktrees and harnesses', () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { shared_memory: true } } } });
    const env = { KRONIK_CONFIG_DIR: cfg };
    const launch = (args: string[], dir: string, extra = {}) => {
        const { status, stderr, got } = run(args, { ...env, ...extra }, dir);
        assert.equal(status, 0, stderr);
        return got;
    };
    const codex = launch(['codex'], repo);
    const memory = codex.env.KRONIK_SHARED_MEMORY;
    assert.ok(memory.startsWith(`${join(state, 'memory', 'app-')}`));
    assert.equal(statSync(memory).mode & 0o777, 0o700);
    assert.ok(codex.env.RW_DIRS.split(' ').includes(memory));
    assert.ok(codex.env.PASS_ENV.split(' ').includes('KRONIK_SHARED_MEMORY'));
    assert.ok(codex.env.SANDBOX_NOTE_EXTRA.includes(memory));
    assert.match(codex.env.SANDBOX_NOTE_EXTRA, /MEMORY.md/);
    assert.equal(codex.env.SANDBOX_PINNED, `${repo}\n${memory}`);
    // Another test's launch may have made it.
    const projects = join(home, '.claude/projects');
    assert.deepEqual(existsSync(projects) ? readdirSync(projects) : [], []);
    writeFileSync(join(memory, 'MEMORY.md'), 'Existing notes\n');

    const claude = launch(['claude', '--', '--worktree', 'test'], worktree, { KRONIK_START_DIR: worktree });
    assert.equal(claude.env.KRONIK_SHARED_MEMORY, memory);
    assert.ok(claude.env.SANDBOX_PINNED.split('\n').includes(memory));
    assert.deepEqual(claude.argv, ['claude', '--', '--settings', JSON.stringify({ autoMemoryDirectory: memory }), '--worktree', 'test']);
    assert.equal(readFileSync(join(memory, 'MEMORY.md'), 'utf8'), 'Existing notes\n');

    const sub = join(repo, 'memory-test/subdirectory');
    mkdirSync(sub, { recursive: true });
    assert.equal(launch(['codex', sub, '--', 'resume'], root).env.KRONIK_SHARED_MEMORY, memory);
    const claudeWorktree = launch(['claude', '-w', 'memory-test'], sub);
    assert.equal(claudeWorktree.env.KRONIK_SHARED_MEMORY, memory);
    assert.equal(claudeWorktree.env.SANDBOX_PINNED, `${repo}\n${memory}`);
    assert.deepEqual(claudeWorktree.argv, ['claude', repo, '--', '--settings', JSON.stringify({ autoMemoryDirectory: memory }), '--worktree', 'memory-test']);
    const codexWorktree = launch(['codex', '-w', 'memory-test'], worktree);
    assert.equal(codexWorktree.env.KRONIK_SHARED_MEMORY, memory);
    assert.equal(codexWorktree.env.SANDBOX_PINNED, `${repo}\n${memory}`);
    assert.equal(codexWorktree.env.SANDBOX_WORKTREE, 'memory-test');
    assert.deepEqual(codexWorktree.argv, ['codex', repo, '--']);
    const other = join(root, 'another/app');
    gitDir(join(other, '.git'));
    const otherMemory = launch(['codex'], other).env.KRONIK_SHARED_MEMORY;
    assert.notEqual(otherMemory, memory);
    assert.equal(existsSync(join(otherMemory, 'MEMORY.md')), false);
    const outside = join(root, 'no-git-project');
    mkdirSync(outside);
    assert.notEqual(launch(['codex'], outside).env.KRONIK_SHARED_MEMORY, otherMemory);
});

test('shared memory can be disabled or used with explicit Claude settings', () => {
    const cfg = newConfig({ sandbox: { shared_memory: true }, workspaces: { Test: { room: 'test@muc.example.org', sandbox: { shared_memory: false } } } });
    const disabled = run(['codex'], { KRONIK_CONFIG_DIR: cfg, KRONIK_SHARED_MEMORY: '/stale' }, repo);
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.equal(disabled.got.env.KRONIK_SHARED_MEMORY, undefined);
    assert.doesNotMatch(disabled.got.env.RW_DIRS, /\/memory\//);

    const enabled = newConfig({ sandbox: { shared_memory: true }, workspaces: { Test: { room: 'test@muc.example.org' } } });
    const args = ['claude', repo, '--', '--settings', '{"model":"sonnet"}'];
    const explicit = run(args, { KRONIK_CONFIG_DIR: enabled }, root);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.deepEqual(explicit.got.argv, args);
    assert.match(explicit.stderr, /explicit --settings/);
    assert.ok(explicit.got.env.KRONIK_SHARED_MEMORY);
});

test('shared memory separates projects under a home repo and uses a submodule checkout root', () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { shared_memory: true } } } });
    const dotHome = mkdtempSync(join(root, 'memory-dotfiles-home-'));
    gitDir(join(dotHome, '.git'));
    const a = join(dotHome, 'proj-a');
    const b = join(dotHome, 'proj-b');
    mkdirSync(a);
    mkdirSync(b);
    const memory = (dir: string) => {
        const { status, stderr, got } = run(['codex'], { HOME: dotHome, KRONIK_CONFIG_DIR: cfg }, dir);
        assert.equal(status, 0, stderr);
        return got.env.KRONIK_SHARED_MEMORY;
    };
    assert.notEqual(memory(a), memory(b), 'unrelated directories must have separate project memory');

    const outer = join(dotHome, 'super');
    const lib = join(outer, 'lib');
    const sub = join(lib, 'src');
    gitDir(join(outer, '.git'));
    gitDir(join(outer, '.git/modules/lib'));
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(lib, '.git'), 'gitdir: ../.git/modules/lib\n');
    assert.equal(memory(lib), memory(sub), 'a submodule shares memory with its subdirectories');
    assert.notEqual(memory(outer), memory(lib), 'a submodule has its own project memory');

    const stray = join(dotHome, 'stray');
    mkdirSync(join(stray, '.git'), { recursive: true });
    mkdirSync(join(stray, 'a'));
    mkdirSync(join(stray, 'b'));
    assert.notEqual(memory(join(stray, 'a')), memory(join(stray, 'b')), 'an empty .git directory is not a repository');
});

test('both sandbox backends let Claude and Codex persist the same project memory', (t) => {
    if (
        spawnSync('agent-bwrap', ['--ro-bind', '/', '/', 'true']).status !== 0 &&
        spawnSync('bwrap', ['--unshare-user', '--ro-bind', '/', '/', 'true']).status !== 0
    ) {
        return t.skip(linuxOnly || 'bwrap is missing or may not make user namespaces');
    }
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { shared_memory: true } } } });
    const apps = mkdtempSync(join(root, 'memory-apps-'));
    script(
        join(apps, 'claude'),
        `#!/bin/sh
set -eu
printf '%s\n' "$@"
echo claude > "$KRONIK_SHARED_MEMORY/MEMORY.md"
`,
    );
    script(
        join(apps, 'codex'),
        `#!/bin/sh
set -eu
# The parent is visible so the memory directory can be reached, but its other
# projects are outside this sandbox.
set -- "$(dirname "$KRONIK_SHARED_MEMORY")"/*
[ "$#" -eq 1 ]
cat "$KRONIK_SHARED_MEMORY/MEMORY.md"
echo codex >> "$KRONIK_SHARED_MEMORY/MEMORY.md"
printf '%s\n' "$KRONIK_SHARED_MEMORY"
`,
    );
    const launch = (backend: string, harness: string, dir: string) =>
        spawnSync(process.execPath, [kronik, 'sandbox', harness, dir], {
            encoding: 'utf8',
            env: {
                PATH: `${apps}:${bin}:${process.env.PATH}`,
                HOME: home,
                XDG_STATE_HOME: xdgState,
                HERDR_ENV: '1',
                HERDR_BIN_PATH: join(bin, 'herdr'),
                HERDR_PANE_ID: 'w1:p2',
                KRONIK_CONVERSE_BIN: join(bin, 'converse'),
                KRONIK_CONFIG_DIR: cfg,
                KRONIK_STATE_DIR: state,
                KRONIK_RUNTIME_DIR: join(root, 'run'),
                TMPDIR: root,
                NO_PLAYWRIGHT: '1',
                SANDBOX_BACKEND: backend,
            },
        });
    for (const backend of ['srt', 'bwrap']) {
        const claude = launch(backend, 'claude', repo);
        assert.equal(claude.status, 0, claude.stderr);
        const setting = claude.stdout.split('\n').find((line) => line.startsWith('{"autoMemoryDirectory":'));
        assert.ok(setting, claude.stdout);
        const memory = JSON.parse(setting).autoMemoryDirectory;
        assert.equal(readFileSync(join(memory, 'MEMORY.md'), 'utf8'), 'claude\n');
        const codex = launch(backend, 'codex', worktree);
        assert.equal(codex.status, 0, codex.stderr);
        assert.equal(codex.stdout, `claude\n${memory}\n`);
        assert.equal(readFileSync(join(memory, 'MEMORY.md'), 'utf8'), 'claude\ncodex\n');
    }
});

test('Kronik reads what a sandboxed Claude is doing from outside, until it is killed', async (t) => {
    if (
        spawnSync('agent-bwrap', ['--ro-bind', '/', '/', 'true']).status !== 0 &&
        spawnSync('bwrap', ['--unshare-user', '--ro-bind', '/', '/', 'true']).status !== 0
    ) {
        return t.skip(linuxOnly || 'bwrap is missing or may not make user namespaces');
    }
    const { KRONIK_STATE_DIR } = process.env;
    process.env.KRONIK_STATE_DIR = mkdtempSync(join(root, 'status-state-'));
    t.after(() => {
        if (KRONIK_STATE_DIR === undefined) delete process.env.KRONIK_STATE_DIR;
        else process.env.KRONIK_STATE_DIR = KRONIK_STATE_DIR;
    });
    const apps = mkdtempSync(join(root, 'status-apps-'));
    script(
        join(apps, 'claude'),
        `#!/bin/sh
mkdir -p ~/.claude/sessions
echo '{"status":"waiting","waitingFor":"permission prompt"}' > ~/.claude/sessions/$$.json
while [ ! -e go ]; do sleep 0.05; done
kill -9 $$
`,
    );
    for (const backend of ['srt', 'bwrap']) {
        const workspace = mkdtempSync(join(root, 'status-ws-'));
        const child = spawn(process.execPath, [kronik, 'sandbox', 'claude', workspace], {
            stdio: 'ignore',
            env: {
                ...baseEnv,
                PATH: `${apps}:${bin}:${process.env.PATH}`,
                KRONIK_SANDBOX_SCRIPT: '',
                KRONIK_STATE_DIR: process.env.KRONIK_STATE_DIR,
                CLAUDE_SANDBOX_SESSIONS: '/stale',
                TMPDIR: root,
                NO_PLAYWRIGHT: '1',
                SANDBOX_BACKEND: backend,
            },
        });
        const ended = new Promise((done) => child.on('exit', done));
        try {
            for (const end = Date.now() + 20_000; !claudeStatus('test-tab-2'); await new Promise((r) => setTimeout(r, 50)))
                assert.ok(Date.now() < end && child.exitCode === null, `${backend}: no status`);
            assert.deepEqual(claudeStatus('test-tab-2'), { state: 'waiting', waitingFor: 'permission prompt' });
            writeFileSync(join(workspace, 'go'), '');
            await ended;
            assert.equal(claudeStatus('test-tab-2'), null, backend);
        } finally {
            child.kill('SIGKILL');
        }
    }
});

test('a symlink in the shared memory store is refused', () => {
    const ownState = mkdtempSync(join(root, 'linked-memory-state-'));
    symlinkSync(home, join(ownState, 'memory'));
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { shared_memory: true } } } });
    const result = run(['codex'], { KRONIK_CONFIG_DIR: cfg, KRONIK_STATE_DIR: ownState }, repo);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /shared memory directory .* is a symlink/);
});

test("list settings in the block's env reach agent-sandbox.sh, with Kronik's added", () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { env: { EXTRA_PATH: '/opt/go/bin', PASS_ENV: 'GOPATH' } } } } });
    const { status, stderr, got } = run(['claude'], { KRONIK_CONFIG_DIR: cfg });
    assert.equal(status, 0, stderr);
    assert.equal(got.env.EXTRA_PATH.split(':')[0], '/opt/go/bin');
    assert.equal(got.env.PASS_ENV.split(' ')[0], 'GOPATH');
    assert.ok(got.env.PASS_ENV.split(' ').includes('KRONIK_SOCKET'));
});

test('a project_root in the block wins, and from the main checkout no git dir is added', () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { project_root: join(root, 'aws') } } } });
    const { status, stderr, got } = run(['claude'], { KRONIK_CONFIG_DIR: cfg }, repo);
    assert.equal(status, 0, stderr);
    assert.equal(got.env.PROJECT_ROOT, join(root, 'aws'));
    assert.equal(got.env.RW_DIRS, join(shared, 'gizmo'));
    // The caller's wins over both.
    assert.equal(run(['claude'], { KRONIK_CONFIG_DIR: cfg, PROJECT_ROOT: '/src' }, repo).got.env.PROJECT_ROOT, '/src');
});

test("a worktree's .git file the repo doesn't point back at, and a repo in $HOME, give no mounts", () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: {} } } });
    // An agent's .git file that aims the inferred dirs at $HOME.
    const forged = join(root, 'forged');
    mkdirSync(join(forged, 'x'), { recursive: true });
    writeFileSync(join(forged, '.git'), 'gitdir: ./x\n');
    writeFileSync(join(forged, 'x/commondir'), `${home}\n`);
    writeFileSync(join(forged, 'x/gitdir'), `${join(forged, '.git')}\n`);
    // One that points at a real worktree's record, which points elsewhere.
    const stolen = join(root, 'stolen');
    mkdirSync(stolen);
    writeFileSync(join(stolen, '.git'), `gitdir: ${join(repo, '.git/worktrees/tab-2')}\n`);
    for (const dir of [forged, stolen]) {
        const { status, stderr, got } = run(['claude'], { KRONIK_CONFIG_DIR: cfg }, dir);
        assert.equal(status, 0, stderr);
        assert.equal(got.env.PROJECT_ROOT, undefined, dir);
        assert.equal(got.env.RW_DIRS, join(shared, 'gizmo'), dir);
    }
    // A repo right in $HOME would make $HOME the project root.
    const dotfiles = join(home, 'dotfiles');
    mkdirSync(join(dotfiles, '.git'), { recursive: true });
    const { status, stderr, got } = run(['claude'], { KRONIK_CONFIG_DIR: cfg }, dotfiles);
    assert.equal(status, 0, stderr);
    assert.equal(got.env.PROJECT_ROOT, undefined);
    // Nor do a dotdir's repo, and one outside $HOME, bring in what's beside them.
    for (const dir of [join(home, '.config/nvim'), join(root, 'tmp/app')]) {
        mkdirSync(join(dir, '.git'), { recursive: true });
        const r = run(['claude'], { KRONIK_CONFIG_DIR: cfg }, dir);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.got.env.PROJECT_ROOT, undefined, dir);
    }
});

test("~/.claude in git isn't asked for read-only, which Claude couldn't start with", () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: {} } } });
    const own = mkdtempSync(join(root, 'claude-in-git-'));
    const skill = join(own, '.claude/skills/mine');
    mkdirSync(skill, { recursive: true });
    spawnSync('git', ['init', '-q', join(own, '.claude')]);
    const env = { KRONIK_CONFIG_DIR: cfg, HOME: own, CLAUDE_CONFIG_DIR: '', CLAUDE_SANDBOX_HOME: '' };
    const ro = (harness: string) => {
        const r = run([harness], env, skill);
        assert.equal(r.status, 0, r.stderr);
        assert.ok(r.got.env.RW_DIRS.split(' ').includes(join(own, '.claude/.git')), r.got.env.RW_DIRS);
        return r.got.env.RO_BINDS.split(':').includes(join(own, '.claude'));
    };
    assert.deepEqual(['claude', 'codex'].map(ro), [false, true]);
});

test("npm's global dir is the workspace's, unless the user names one", () => {
    const dir = (env = {}, cwd?: string) => run(['claude'], env, cwd).got.env.NPM_GLOBAL_DIR;
    const own = join(home, '.cache/agent-sandbox/npm/test');
    assert.equal(dir(), own);
    assert.equal(dir({}, worktree), own, 'a worktree has another one');
    assert.equal(dir({ SANDBOX_CACHE_HOME: '/cache' }), '/cache/npm/test');
    assert.equal(dir({ NPM_GLOBAL_DIR: '/mine' }), '/mine');
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { env: { NPM_GLOBAL_DIR: '/block' } } } } });
    assert.equal(dir({ KRONIK_CONFIG_DIR: cfg }), '/block');
});

test('skill_dirs reach agent-sandbox.sh', () => {
    const cfg = newConfig({
        sandbox: { skill_dirs: ['~/skills'] },
        workspaces: { Test: { room: 'test@muc.example.org', sandbox: { skill_dirs: ['/opt/skills'] } } },
    });
    const { status, stderr, got } = run(['claude'], { KRONIK_CONFIG_DIR: cfg });
    assert.equal(status, 0, stderr);
    assert.equal(got.env.SKILL_DIRS, `${join(home, 'skills')}:/opt/skills`);
});

test('kronik setup lists the dirs that skill links lead to, not where an agent could have aimed one', () => {
    const own = mkdtempSync(join(root, 'skills-home-'));
    for (const d of ['.claude/skills', '.agents/skills/shared', 'src/skills/a', 'src/skills/b', '.ssh/keys', 'lone'])
        mkdirSync(join(own, d), { recursive: true });
    for (const d of ['.agents/skills/shared', 'src/skills/a', 'src/skills/b', 'lone']) writeFileSync(join(own, d, 'SKILL.md'), '');
    for (const d of ['.agents/skills/shared', 'src/skills/a', 'src/skills/b', '.ssh/keys', 'lone']) {
        symlinkSync(join(own, d), join(own, '.claude/skills', d.split('/').pop()!));
    }
    const config = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { allow: ['ssh'] } } } });
    const setup = () =>
        spawnSync(process.execPath, [kronik, 'setup', 'Test'], {
            encoding: 'utf8',
            cwd: home, // Not a repo, which setup would add to the workspace.
            env: { PATH: `${bin}:/usr/bin:/bin`, HOME: own, KRONIK_CONFIG_DIR: config, KRONIK_STATE_DIR: state, ...onLinux },
        });
    let r = setup();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Check them/);
    const saved = () => JSON.parse(readFileSync(join(config, 'config.json'), 'utf8')).workspaces.Test.sandbox;
    assert.deepEqual(saved(), { allow: ['ssh'], skill_dirs: [join(own, 'src/skills')] });
    // The user's list stays as it is.
    writeFileSync(join(config, 'config.json'), JSON.stringify({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { skill_dirs: [] } } } }));
    r = setup();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(saved(), { skill_dirs: [] });
});

test('commands that run on Node get wrappers with the Node running Kronik, not their whole bin dir', () => {
    // As npm installs them: links beside node.
    const prefix = join(root, 'npm');
    const pkgDir = join(prefix, 'lib', 'cli');
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    cpSync(daemonModule, join(pkgDir, 'node_modules/@converse/daemon'), { recursive: true });
    const fake = readFileSync(join(bin, 'converse'), 'utf8').replace(/^#!.*\n/, '');
    // Runs as the sh fake does, under a Node shebang.
    script(
        join(pkgDir, 'converse.js'),
        `#!/usr/bin/env node\nif (process.argv[2] === 'which') console.log(process.execPath, process.argv[3]);\n` +
            `else { const r = require('child_process').spawnSync('sh', ['-c', ${JSON.stringify(fake)}, 'sh', ...process.argv.slice(2)], { stdio: 'inherit' }); process.exit(r.status); }\n`,
    );
    writeFileSync(join(pkgDir, 'package.json'), '{"name":"@converse/cli"}');
    mkdirSync(join(pkgDir, 'skill'));
    writeFileSync(join(pkgDir, 'skill/SKILL.md'), '');
    symlinkSync('../lib/cli/converse.js', join(prefix, 'bin/converse'));
    symlinkSync(kronik, join(prefix, 'bin/kronik'));
    symlinkSync(process.execPath, join(prefix, 'bin/node'));
    const { status, stderr, got } = run(['claude'], { KRONIK_CONVERSE_BIN: join(prefix, 'bin/converse'), PATH: `${prefix}/bin:${bin}:/usr/bin:/bin` });
    assert.equal(status, 0, stderr);
    const dir = join(state, 'bin/test-tab-2');
    assert.equal(got.env.EXTRA_PATH, dir);
    assert.ok(!got.env.RO_BINDS.split(':').includes(join(prefix, 'bin')));
    assert.ok(got.env.RO_BINDS.split(':').includes(dir));
    // The skill that setup links is in a mounted dir, so it needs no skill_dirs.
    process.env.KRONIK_CONVERSE_BIN = join(prefix, 'bin/converse');
    const skill = cliSkill()?.dir;
    delete process.env.KRONIK_CONVERSE_BIN;
    assert.equal(skill, join(realpathSync(pkgDir), 'skill'));
    assert.ok(under(skill, got.env.RO_BINDS.split(':')));
    const which = spawnSync(join(dir, 'converse'), ['which', "it's"], { encoding: 'utf8', env: { PATH: '/nonexistent' } });
    assert.equal(which.stdout, `${process.execPath} it's\n`);
    assert.match(spawnSync(join(dir, 'kronik'), ['--help'], { encoding: 'utf8' }).stdout, /Usage: kronik/);
});

test('a full-access host account gets only its verified restricted endpoint in a custom directory', () => {
    const own = join(root, 'own-dir');
    mkdirSync(own);
    const cfg = join(root, 'own-dir.json');
    const cli = join(bin, 'own-converse');
    script(cli, `#!/bin/sh\ncase "$1" in accounts) echo '${JSON.stringify({ name: 'test-tab-2', config: cfg, jid: 'a@example.org' })}' ;; esac\n`);
    const env = { KRONIK_CONVERSE_BIN: cli, FAKE_ACCOUNT_CONFIG: cfg };
    for (const endpoint of [{ restricted_dir: own }, { restricted_socket: join(own, 'sock') }]) {
        writeFileSync(cfg, JSON.stringify({ access: 'full', mode: 'bot', nick: 'gizmo', policy: { rooms: ['test@muc.example.org'] }, ...endpoint }));
        const r = run(['claude'], env);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.got.env.CONVERSE_SOCKET, join(own, 'sock'));
        assert.ok(r.got.env.RO_BINDS.split(':').includes(join(own, 'sock')));
        assert.ok(!r.got.env.RO_BINDS.split(':').includes(own));
    }
});

test('a socket path with a restricted-looking name still needs a restricted handshake', () => {
    const { status, stderr, got } = run(['claude'], { FAKE_ENDPOINT_ACCESS: 'full' });
    assert.equal(status, 0, stderr);
    assert.equal(got.env.CONVERSE_SOCKET, undefined);
    assert.ok(!got.env.RO_BINDS.split(':').includes(restricted));
    assert.match(stderr, /Converse did not verify a restricted socket/);
});

test("a subdirectory of a repo gets the repo's git dir writable, unless the repo is $HOME", () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: {} } } });
    const sub = join(repo, 'packages/web');
    mkdirSync(sub, { recursive: true });
    assert.equal(run(['claude'], { KRONIK_CONFIG_DIR: cfg }, sub).got.env.RW_DIRS, `${join(repo, '.git')} ${join(shared, 'gizmo')}`);
    const dotHome = mkdtempSync(join(root, 'git-home-'));
    mkdirSync(join(dotHome, '.git'));
    mkdirSync(join(dotHome, 'notes'));
    assert.equal(run(['claude'], { KRONIK_CONFIG_DIR: cfg, HOME: dotHome }, join(dotHome, 'notes')).got.env.RW_DIRS, join(shared, 'gizmo'));
});

test('the rest of the checkout around a subdirectory is read-only, unless the user has it writable', () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: {} } } });
    const outside = join(root, 'outside/app');
    gitDir(join(outside, '.git'));
    const sub = join(outside, 'packages/web');
    mkdirSync(sub, { recursive: true });
    const ro = (env: NodeJS.ProcessEnv, cwd: string) => run(['claude'], { KRONIK_CONFIG_DIR: cfg, ...env }, cwd).got.env.RO_BINDS.split(':');
    assert.ok(ro({}, sub).includes(outside));
    assert.ok(!ro({}, outside).includes(outside), 'the workspace itself is asked for read-only');
    assert.ok(!ro({ RW_DIRS: join(root, 'outside') }, sub).includes(outside), "the user's writable dir is made read-only");
    // A linked worktree's is the worktree.
    mkdirSync(join(worktree, 'src'));
    assert.ok(ro({}, join(worktree, 'src')).includes(worktree));
});

test("an agent can't pass a directory off as its repo's git dir", () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: {} } } });
    const rw = (cwd: string) => run(['claude'], { KRONIK_CONFIG_DIR: cfg }, cwd).got.env.RW_DIRS;
    // A .git that is a symlink, above the workspace.
    const keys = join(root, 'keys');
    gitDir(keys);
    const linked = join(root, 'linked-git');
    mkdirSync(join(linked, 'packages/a'), { recursive: true });
    symlinkSync(keys, join(linked, '.git'));
    assert.equal(rw(join(linked, 'packages/a')), join(shared, 'gizmo'));
    // A worktree that is its own record, so that <repo>/.claude is the "repo".
    const own = join(repo, '.claude/worktrees/tab-3');
    mkdirSync(own);
    writeFileSync(join(own, '.git'), `gitdir: ${own}\n`);
    writeFileSync(join(own, 'commondir'), '../..\n');
    writeFileSync(join(own, 'gitdir'), `${join(own, '.git')}\n`);
    assert.equal(rw(own), join(shared, 'gizmo'));
    // Or has another agent's worktree hold it.
    const other = join(repo, '.claude/worktrees/tab-4');
    mkdirSync(other);
    writeFileSync(join(own, '.git'), `gitdir: ${other}\n`);
    writeFileSync(join(other, 'commondir'), '../..\n');
    writeFileSync(join(other, 'gitdir'), `${join(own, '.git')}\n`);
    assert.equal(rw(own), join(shared, 'gizmo'));
});

test("a worktree of a bare repo right in $HOME gets the repo's git dir", () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: {} } } });
    const bare = join(home, 'proj.git');
    const wt = join(home, 'proj-main');
    gitDir(bare);
    mkdirSync(join(bare, 'worktrees/proj-main'), { recursive: true });
    mkdirSync(wt);
    writeFileSync(join(wt, '.git'), `gitdir: ${join(bare, 'worktrees/proj-main')}\n`);
    writeFileSync(join(bare, 'worktrees/proj-main/commondir'), '../..\n');
    writeFileSync(join(bare, 'worktrees/proj-main/gitdir'), `${join(wt, '.git')}\n`);
    assert.equal(run(['claude'], { KRONIK_CONFIG_DIR: cfg }, wt).got.env.RW_DIRS, `${bare} ${join(shared, 'gizmo')}`);
});

test('kronik setup lists a skills dir that is itself a link', () => {
    const own = mkdtempSync(join(root, 'linked-skills-home-'));
    for (const d of ['.claude', '.codex', '.agents', 'dotfiles/skills/a', 'empty']) mkdirSync(join(own, d), { recursive: true });
    writeFileSync(join(own, 'dotfiles/skills/a/SKILL.md'), '');
    symlinkSync(join(own, 'dotfiles/skills'), join(own, '.claude/skills'));
    symlinkSync(join(own, '.claude/skills'), join(own, '.codex/skills'));
    symlinkSync(join(own, 'empty'), join(own, '.agents/skills'));
    const config = newConfig({ workspaces: { Test: { room: 'test@muc.example.org' } } });
    const r = spawnSync(process.execPath, [kronik, 'setup', 'Test'], {
        encoding: 'utf8',
        cwd: home, // Not a repo, which setup would add to the workspace.
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: own, KRONIK_CONFIG_DIR: config, KRONIK_STATE_DIR: state, ...onLinux },
    });
    assert.equal(r.status, 0, r.stderr);
    const saved = JSON.parse(readFileSync(join(config, 'config.json'), 'utf8')).workspaces.Test.sandbox;
    assert.deepEqual(saved.skill_dirs, [join(own, 'dotfiles/skills')]);
});

test('dirs with a space in their names get through', () => {
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { rw_dirs: ['/My Projects'], ref_dirs: ['/a'] } } } });
    const { status, stderr, got } = run(['claude'], { KRONIK_CONFIG_DIR: cfg, RW_DIRS: '/x /y' }, root);
    assert.equal(status, 0, stderr);
    assert.equal(got.env.RW_DIRS, `/My Projects\n/x\n/y\n${join(shared, 'gizmo')}\n`);
    assert.equal(got.env.REF_DIRS, `/a ${shared}`);
});

test('a mistake in the config shows before the daemon is started', () => {
    const started = join(root, 'daemon-started');
    assert.equal(run(['claude'], { FAKE_DAEMON_STARTED: started }).status, 0);
    assert.ok(existsSync(started));
    rmSync(started);
    const r = run(['claude'], {
        FAKE_DAEMON_STARTED: started,
        KRONIK_CONFIG_DIR: newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { rw_dir: [] } } } }),
    });
    assert.equal(r.status, 1);
    assert.ok(!existsSync(started));
});

test('kronik setup writes through a linked config.json', () => {
    const dir = newConfig({ workspaces: { Test: { room: 'test@muc.example.org' } } });
    const target = join(mkdtempSync(join(root, 'dotfiles-')), 'kronik.json');
    writeFileSync(target, readFileSync(join(dir, 'config.json')));
    const linked = mkdtempSync(join(root, 'linked-'));
    symlinkSync(target, join(linked, 'config.json'));
    const r = spawnSync(process.execPath, [kronik, 'setup', 'Test'], {
        encoding: 'utf8',
        cwd: home, // Not a repo, which setup would add to the workspace.
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, KRONIK_CONFIG_DIR: linked, KRONIK_STATE_DIR: state, ...onLinux },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(lstatSync(join(linked, 'config.json')).isSymbolicLink());
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')).workspaces.Test, { room: 'test@muc.example.org', sandbox: {} });
});

test('without a sandbox block, or with it turned off, nothing is added or inferred', () => {
    for (const cfg of [
        { workspaces: { Test: { room: 'test@muc.example.org' } } },
        { sandbox: { allow: ['ssh'] }, workspaces: { Test: { room: 'test@muc.example.org', sandbox: false } } },
    ]) {
        const { status, stderr, got } = run(['claude'], { KRONIK_CONFIG_DIR: newConfig(cfg) }, worktree);
        assert.equal(status, 0, stderr);
        assert.equal(got.env.ALLOW_SSH, undefined);
        assert.equal(got.env.PROJECT_ROOT, undefined);
        assert.equal(got.env.RW_DIRS, join(shared, 'gizmo'));
    }
});

test('a malformed sandbox block says what is wrong', () => {
    const cases = [
        [{ sandbox: { rw_dir: [] } }, /"sandbox" at the top of the config has "rw_dir", which it doesn't take/],
        [
            { workspaces: { Test: { room: 'test@muc.example.org', sandbox: { allow: ['herdr'] } } } },
            /"sandbox.allow" of workspace "Test" has herdr; it takes gui, ssh, ssh_dir, docker/,
        ],
        [
            { workspaces: { Test: { room: 'test@muc.example.org', sandbox: { rw_dirs: '~/x' } } } },
            /"sandbox.rw_dirs" of workspace "Test" must be a list of strings/,
        ],
    ] as const;
    for (const [cfg, why] of cases) {
        const { status, stderr } = run(['claude'], { KRONIK_CONFIG_DIR: newConfig({ workspaces: { Test: { room: 'test@muc.example.org' } }, ...cfg }) });
        assert.equal(status, 1);
        assert.match(stderr, why);
    }
});

test('kronik setup gives the workspace a sandbox block, and says when a launcher goes first', () => {
    const config = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', launcher: '~/bin/old.sh' } }, max_tabs: 4 });
    const setup = (args: string[], env = {}) =>
        spawnSync(process.execPath, [kronik, 'setup', ...args], {
            encoding: 'utf8',
            cwd: home, // Not a repo, which setup would add to the workspace.
            env: {
                PATH: `${bin}:/usr/bin:/bin`,
                HOME: home,
                KRONIK_CONFIG_DIR: config,
                KRONIK_STATE_DIR: join(root, 'state'),
                HERDR_BIN_PATH: join(bin, 'herdr'),
                ...onLinux,
                ...env,
            },
        });
    chmodSync(join(config, 'config.json'), 0o600);

    let r = setup([], { HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'w1' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Gave "Test" a sandbox block/);
    assert.match(r.stdout, /Its launcher, ~\/bin\/old\.sh, still goes first/);
    const saved = JSON.parse(readFileSync(join(config, 'config.json'), 'utf8'));
    assert.deepEqual(saved, { workspaces: { Test: { room: 'test@muc.example.org', launcher: '~/bin/old.sh', sandbox: {} } }, max_tabs: 4 });
    assert.equal(statSync(join(config, 'config.json')).mode & 0o777, 0o600);

    // A block the user filled in stays.
    writeFileSync(join(config, 'config.json'), JSON.stringify({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { allow: ['ssh'] } } } }));
    r = setup(['Test']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /has a sandbox block .* already/);
    assert.deepEqual(JSON.parse(readFileSync(join(config, 'config.json'), 'utf8')).workspaces.Test, {
        room: 'test@muc.example.org',
        sandbox: { allow: ['ssh'] },
    });

    // So does a sandbox the user turned off, until they remove that.
    const off = JSON.stringify({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: false } } });
    writeFileSync(join(config, 'config.json'), off);
    r = setup(['Test']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /The sandbox of "Test" is off.*remove "sandbox": false from its entry in .*config\.json and run this again/);
    assert.doesNotMatch(r.stdout, /sandbox block/);
    assert.equal(readFileSync(join(config, 'config.json'), 'utf8'), off);

    // Only a workspace Kronik already has.
    r = setup(['Nope']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no workspace "Nope".*add it there first/);
    r = setup([], { HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'w2' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /isn't set up for workspace "Other"; add it/);
    assert.equal(setup([]).status, 1);
});

test('what agent-sandbox.sh mounts read-only from the home directory is so for Docker too', () => {
    const source = readFileSync(new URL('../sandbox/agent-sandbox.sh', import.meta.url), 'utf8');
    const mounted = [...source.matchAll(/--ro-bind "\$HOME\/([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(mounted)].sort(), [...BWRAP_READ_ONLY].sort());
});

test("an agent allowed Docker gets a socket of Kronik's, for as long as it runs, and not the daemon's", { skip: linuxOnly }, async () => {
    const daemon = join(root, 'daemon.sock');
    const volumes: any[] = []; // What it was asked to make, before it hung up.
    const server = createServer((c) =>
        c
            .on('error', () => {})
            .on('data', (d) => {
                const [, json] = String(d).split('\r\n\r\n');
                if (String(d).startsWith('POST') && String(d).includes('/volumes/create')) volumes.push(JSON.parse(json));
                if (String(d).includes('/images/')) return c.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
                return c.destroy();
            }),
    );
    await new Promise<void>((r) => server.listen(daemon, r));
    server.unref(); // A failure mustn't keep the run waiting.
    const cfg = newConfig({ workspaces: { Test: { room: 'test@muc.example.org', sandbox: { allow: ['docker'], rw_dirs: [join(root, 'aws')] } } } });
    // This process has to serve the socket's daemon meanwhile, so no spawnSync.
    const start = (env: NodeJS.ProcessEnv, body: string, cwd = worktree) =>
        new Promise<{ code: number | null; out: string }>((resolve) => {
            const agent = join(root, 'docker-agent.sh');
            script(agent, `#!/bin/sh\n${body}\n`);
            const child = spawn(process.execPath, [kronik, 'sandbox', env.HARNESS ?? 'claude'], {
                cwd,
                env: { ...baseEnv, KRONIK_CONFIG_DIR: cfg, DOCKER_SOCK: daemon, KRONIK_SANDBOX_SCRIPT: agent, ...env },
            });
            let out = '';
            for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (out += d));
            child.on('close', (code) => resolve({ code, out }));
        });
    const socket = join(root, 'run/.docker/test-tab-2/docker.sock');
    const probe = `echo "host=$DOCKER_HOST kit=$DOCKER_BUILDKIT allow=$ALLOW_DOCKER sock=$DOCKER_SOCK"; [ -S ${socket} ] && echo there; echo "ro=$RO_BINDS pass=$PASS_ENV"; echo "$SANDBOX_NOTE_EXTRA"`;
    const on = await start(
        {},
        `${probe}; curl -s --unix-socket ${socket} http://d/v1.50/swarm; curl -s --unix-socket ${socket} -X POST http://d/v1.50/containers/create -d '{"HostConfig":{"Binds":["/:/x:ro"]}}'`,
    );
    assert.equal(on.code, 0, on.out);
    assert.ok(on.out.includes(`host=unix://${socket} kit=0 allow= sock=\nthere\n`), on.out);
    assert.match(on.out, new RegExp(`ro=.*${join(root, 'run/.docker/test-tab-2')}(:| )`));
    assert.doesNotMatch(on.out, new RegExp(`ro=.*${daemon}`));
    assert.match(on.out, /pass=.*DOCKER_HOST DOCKER_BUILDKIT/);
    assert.match(on.out, /Docker works through a socket of Kronik's/);
    assert.match(on.out, /GET \/swarm isn't allowed/);
    // The workspace, the project root and the block's own dirs, all of them.
    for (const dir of [worktree, projects, join(root, 'aws')]) assert.ok(on.out.includes(dir), `${dir} in ${on.out}`);
    // Writable where the agent can write: the daemon, which hangs up, is asked only for what is allowed.
    const kept = join(root, 'aws-kept');
    mkdirSync(join(kept, 'program'), { recursive: true });
    const write = (dir: string) =>
        `curl -s --unix-socket ${socket} -X POST http://d/v1.50/containers/create -d '{"Image":"x","HostConfig":{"Binds":["${dir}:/x"]}}'; echo`;
    const answers = async (env: NodeJS.ProcessEnv, ...dirs: string[]) =>
        (await start(env, dirs.map(write).join('\n'))).out
            .split('\n')
            .filter((l) => l.startsWith('{"message"'))
            .map((l) => /can't be reached|read-only for this agent|isn't in one of/.exec(l)?.[0] ?? l);
    const [yes, no] = ["can't be reached", 'read-only for this agent'];
    assert.deepEqual(
        await answers(
            {},
            worktree,
            join(worktree, 'made/here'),
            join(repo, '.git'),
            join(root, 'aws'),
            projects,
            repo,
            join(repo, '.git/hooks'),
            join(worktree, '.git'),
            '/etc',
        ),
        [yes, yes, yes, yes, no, no, no, no, "isn't in one of"],
    );
    assert.ok(statSync(join(worktree, 'made/here')).isDirectory());
    rmSync(join(worktree, 'made'), { recursive: true });
    // What RO_BINDS or REF_DIRS has read-only inside a writable directory.
    for (const name of ['RO_BINDS', 'REF_DIRS'])
        assert.deepEqual(await answers({ RW_DIRS: kept, [name]: join(kept, 'program') }, join(kept, 'program'), kept), [no, no], name);
    // Claude's configuration, which the sandbox keeps read-only though it is asked for.
    const home = mkdtempSync(join(root, 'docker-home-'));
    for (const d of ['.claude/hooks', '.claude/projects', '.local/bin', '.local/share/x']) mkdirSync(join(home, d), { recursive: true });
    const fresh = { HOME: home, CLAUDE_CONFIG_DIR: '', CLAUDE_SANDBOX_HOME: '' };
    const claude = (name: string) => join(home, '.claude', name);
    assert.deepEqual(await answers({ ...fresh, RW_DIRS: `${claude('hooks')} ${claude('projects')}` }, claude('hooks'), claude('projects')), [no, yes]);
    // And Codex's.
    for (const d of ['.codex/hooks', '.codex/skills', '.codex/secrets']) mkdirSync(join(home, d), { recursive: true });
    const codex = (name: string) => join(home, '.codex', name);
    const asCodex = { ...fresh, HARNESS: 'codex', CODEX_HOME: '', CODEX_SANDBOX_HOME: '', RW_DIRS: ['hooks', 'skills', 'secrets'].map(codex).join(' ') };
    assert.deepEqual(await answers(asCodex, codex('hooks'), codex('skills'), codex('secrets')), [no, no, yes]);
    // What only the bwrap backend mounts on top.
    const local = { ...fresh, RW_DIRS: join(home, '.local') };
    for (const [SANDBOX_BACKEND, bin] of [
        ['srt', yes],
        ['bwrap', no],
    ])
        assert.deepEqual(await answers({ ...local, SANDBOX_BACKEND }, join(home, '.local/bin')), [bin], SANDBOX_BACKEND);
    // Of a repo the agent has only a directory of, a container gets no more than that.
    const other = join(root, 'other-repo');
    mkdirSync(join(other, 'data'), { recursive: true });
    spawnSync('git', ['init', '-q', other]);
    const devices = async (env: NodeJS.ProcessEnv, dir: string) => {
        volumes.length = 0;
        await start(env, write(dir));
        return volumes.map((v) => v.DriverOpts.device);
    };
    assert.deepEqual(await devices({ RW_DIRS: join(other, 'data') }, join(other, 'data')), [join(other, 'data')]);
    assert.deepEqual(await devices({}, worktree), [repo]);
    // It ends with the agent.
    const gone = async () => {
        for (let i = 0; i < 60; i++) {
            if (
                await new Promise((r) =>
                    connect(socket)
                        .on('connect', function (this: Socket) {
                            this.destroy();
                            r(false);
                        })
                        .on('error', () => r(true)),
                )
            )
                return true;
            await new Promise((r) => setTimeout(r, 100));
        }
        return false;
    };
    assert.ok(await gone());
    assert.match(on.out, /Docker daemon/, 'a daemon that gives no answer is reported');
    // In a skill of a ~/.claude in git, not the rest of that: the sandbox hides some of it.
    const own = mkdtempSync(join(root, 'docker-claude-'));
    const skill = join(own, '.claude/skills/mine');
    mkdirSync(skill, { recursive: true });
    spawnSync('git', ['init', '-q', join(own, '.claude')]);
    const bind = (dir: string) =>
        `curl -s --unix-socket ${socket} -X POST http://d/v1.50/containers/create -d '{"HostConfig":{"Binds":["${dir}:/x:ro"]}}'; echo`;
    const inSkill = await start(
        { HOME: own, CLAUDE_CONFIG_DIR: '', CLAUDE_SANDBOX_HOME: '' },
        [join(own, '.claude'), join(own, '.claude/skills'), skill].map(bind).join('\n'),
        skill,
    );
    const refused = inSkill.out
        .split('\n')
        .filter((l) => l.startsWith('{"message"'))
        .map((l) => l.includes("isn't in one of this agent's directories"));
    assert.deepEqual(refused, [true, true, false], inSkill.out);
    const [off, asked, none, unset] = await Promise.all([
        start({ ALLOW_DOCKER: '0' }, probe),
        start({ KRONIK_CONFIG_DIR: config, ALLOW_DOCKER: '0' }, probe),
        start({ DOCKER_SOCK: join(root, 'nothing') }, probe),
        start({ KRONIK_START_DIR: '' }, probe),
    ]);
    for (const r of [off, asked]) assert.match(r.out, /^host= kit= allow= sock=$/m);
    assert.equal(unset.code, 0, unset.out);
    assert.notEqual(none.code, 0);
    assert.match(none.out, /no docker socket was found/);
    server.close();
});
