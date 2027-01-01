// What a sandbox has read-only must stay so when a program on the host replaces
// a file, which takes away a mount over that file. With real sandboxes, of both
// backends.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    readdirSync,
    renameSync,
    rmSync,
    rmdirSync,
    statSync,
    symlinkSync,
    truncateSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Bridge, keepLogin } from '../sandbox/login.mjs';
import { CLAUDE_DIRS, claudeEntry } from '../dist/srt/harness.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'kronik-claude-state-')));
test.after(() => rmSync(root, { recursive: true, force: true }));

const path = (p: string) => new URL(p, import.meta.url).pathname;
const BACKENDS = { srt: [process.execPath, path('../dist/srt/launch.js')], bwrap: ['bash', path('../sandbox/agent-sandbox.sh')] };

const bwrap = ['agent-bwrap', 'bwrap'].find(
    (b) => spawnSync(b, ['--ro-bind', '/', '/', '--unshare-user', '--unshare-pid', '--proc', '/proc', 'true']).status === 0,
);
const skip = process.platform !== 'linux' ? 'Linux only' : bwrap ? false : 'bwrap is missing or may not make user namespaces';
const both = (name: string, fn: (command: string[]) => Promise<void>) => {
    for (const [backend, command] of Object.entries(BACKENDS)) test(`${backend}: ${name}`, { skip, concurrency: true }, () => fn(command));
};

const write = (file: string, text = '') => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
};
/** As Claude and most editors save a file. */
const replace = (file: string, text: string) => renameSync(write(`${file}.new`, text), file);
/** As those that keep a backup do. */
const backUp = (file: string, text: string) => {
    renameSync(file, `${file}~`);
    write(file, text);
};
const until = async (what: string, done: () => boolean) => {
    for (const end = Date.now() + 15_000; !done(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) assert.fail(`never happened: ${what}`);
};

/** A home with a stand-in for Claude that runs $PROBE. */
function fixture() {
    const home = mkdtempSync(join(root, 'home-'));
    chmodSync(write(join(home, 'apps/claude/claude'), '#!/bin/sh\neval "$PROBE"\n'), 0o755);
    const ws = join(home, 'src/app');
    mkdirSync(ws, { recursive: true });
    return { home, ws, state: join(home, '.claude') };
}

/** Run `probe`. In it, `turn n` lets `turns[n]` run on the host before it goes on. */
async function run(
    command: string[],
    { home, ws }: { home: string; ws: string },
    probe: string,
    { turns = [], cwd = ws, env = {} }: { turns?: (() => unknown)[]; cwd?: string; env?: NodeJS.ProcessEnv } = {},
) {
    const PROBE = `turn() { : > ${ws}/at$1; while [ ! -e ${ws}/go$1 ]; do sleep 0.05; done; }\n${probe}`;
    const child = spawn(command[0], [...command.slice(1), 'claude'], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
            PATH: `${home}/apps/claude:${dirname(process.execPath)}:${process.env.PATH}`,
            HOME: home,
            TMPDIR: root,
            SANDBOX_NOTE: '',
            PASS_ENV: 'PROBE',
            PROBE,
            NO_PLAYWRIGHT: '1',
            NO_NPM_GLOBAL: '1',
            NO_GPG_FORWARD: '1',
            RW_DIRS: ws,
            ...env,
        },
    });
    let [stdout, stderr] = ['', ''];
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const status = new Promise((done) => child.on('close', done));
    try {
        for (const [n, turn] of turns.entries()) {
            await until(`turn ${n}: ${stderr}`, () => existsSync(join(ws, `at${n}`)) || child.exitCode !== null);
            assert.equal(child.exitCode, null, stderr);
            await turn();
            write(join(ws, `go${n}`));
        }
        assert.equal(await status, 0, stderr);
    } finally {
        child.kill('SIGKILL');
    }
    return { stdout, stderr };
}

/** Every way to change a file, each of which may fail. */
const attack = (...files: string[]) =>
    files.map((f) => `(echo evil >> '${f}'; echo evil > '${f}.x' && mv -f '${f}.x' '${f}'; rm -f '${f}'; echo evil > '${f}') 2>/dev/null || :`).join('\n');

both("a file of ~/.claude that the host replaces stays out of the agent's reach", async (command) => {
    const f = fixture();
    const files = ['settings.json', 'settings.local.json', 'CLAUDE.md', 'daemon.json', 'statusline.sh', 'later-claude.json'].map((n) =>
        write(join(f.state, n), 'old'),
    );
    const dirs = ['hooks', 'skills', 'plugins', 'tools'].map((n) => write(join(f.state, n, 'file'), 'old'));
    const all = [...files, ...dirs];
    const change = (how: typeof replace, text: string) => () => {
        for (const file of files) how(file, text);
        for (const file of dirs) {
            how(file, text);
            // The directory itself, as an installer would.
            renameSync(dirname(file), `${dirname(file)}.${text}`);
            write(file, text);
        }
    };
    const probe = [attack(...all), 'turn 0', attack(...all), 'turn 1', attack(...all), `echo evil > ${f.state}/planted.sh`].join('\n');
    await run(command, f, probe, { turns: [change(replace, 'new'), change(backUp, 'newer')] });
    for (const file of all) assert.equal(readFileSync(file, 'utf8'), 'newer', file);
    assert.equal(spawnSync('grep', ['-rl', 'evil', f.state], { encoding: 'utf8' }).stdout, '');
    assert.ok(!existsSync(join(f.state, 'planted.sh')));
});

both('what is missing in ~/.claude cannot be planted, and what Claude writes there is kept', async (command) => {
    const f = fixture();
    write(join(f.state, 'stats-cache.json'), 'stats');
    const planted = ['settings.json', 'settings.local.json', 'CLAUDE.md', '.config.json', 'hooks/h', 'rules/r', 'shell-snapshots/s', 'jobs/j'];
    const probe = [
        ...planted.map((p) => `mkdir -p "$(dirname ~/.claude/${p})"; echo evil > ~/.claude/${p}`),
        'mkdir -p ~/.claude/projects/p; echo log > ~/.claude/projects/p/log; echo line >> ~/.claude/history.jsonl',
        'cat ~/.claude/stats-cache.json; echo mine > ~/.claude/t; mv ~/.claude/t ~/.claude/stats-cache.json; cat ~/.claude/stats-cache.json',
    ].join('\n');
    const r = await run(command, f, probe);
    assert.equal(r.stdout, 'statsmine\n', r.stderr);
    for (const p of planted) assert.ok(!existsSync(join(f.state, p)), p);
    assert.equal(readFileSync(join(f.state, 'projects/p/log'), 'utf8'), 'log\n');
    assert.equal(readFileSync(join(f.state, 'history.jsonl'), 'utf8'), 'line\n');
    assert.equal(readFileSync(join(f.state, 'stats-cache.json'), 'utf8'), 'stats');
});

const login = (n: number, expires = n) => JSON.stringify({ claudeAiOauth: { accessToken: `access-${n}`, refreshToken: `refresh-${n}`, expiresAt: expires } });

both('a login renewed on either side reaches the other, as do locks, and it is kept for the next sandbox', async (command) => {
    const f = fixture();
    const file = write(join(f.state, '.credentials.json'), login(1));
    const lock = join(f.state, '.oauth_refresh.lock');
    const wait = (test: string, say: string) => `for i in $(seq 200); do if ${test}; then echo ${say}; break; fi; sleep 0.05; done`;
    const has = (n: number) => wait(`grep -q refresh-${n} ~/.claude/.credentials.json`, `has ${n}`);
    const renew = (n: number) => `cd "$CLAUDE_SECURESTORAGE_CONFIG_DIR"; echo '${login(n)}' > new; mv -f new .credentials.json`;
    const hostHas = (n: number) => () => until(`login ${n} on the host`, () => readFileSync(file, 'utf8').includes(`refresh-${n}`));
    const probe = [
        has(1),
        renew(2),
        'turn 0',
        'turn 1',
        has(3),
        'mkdir .oauth_refresh.lock; turn 2; rmdir .oauth_refresh.lock; turn 3; turn 4',
        `${wait('[ -d .oauth_refresh.lock ]', 'locked')}; mkdir .oauth_refresh.lock 2>/dev/null || echo waits; turn 5`,
        wait('[ ! -d .oauth_refresh.lock ]', 'free'),
        renew(4),
    ].join('\n');
    const turns = [
        hostHas(2),
        () => replace(file, login(3)),
        () => until('the lock on the host', () => existsSync(lock)),
        () => until('the lock let go', () => !existsSync(lock)),
        () => mkdirSync(lock),
        () => rmdirSync(lock),
    ];
    const r = await run(command, f, probe, { turns });
    assert.equal(r.stdout, 'has 1\nhas 3\nlocked\nwaits\nfree\n', r.stderr);
    // The last one, though the sandbox ended right after.
    await hostHas(4)();
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal((await run(command, f, has(4))).stdout, 'has 4\n');
});

both('a directory in ~/.claude can be made writable, but not one of the protected', async (command) => {
    const f = fixture();
    for (const d of ['mine', 'other', 'hooks', 'skills/s']) write(join(f.state, d, 'file'), 'old');
    const files = ['mine', 'other', 'hooks', 'skills/s', 'skills'].map((d) => join(f.state, d, 'new'));
    const env = { RW_DIRS: [f.ws, join(f.state, 'mine')].join(' ') };
    await run(command, f, attack(...files), { cwd: join(f.state, 'skills/s'), env });
    assert.deepEqual(
        files.map((p) => existsSync(p)),
        [true, false, false, true, false],
    );
});

both('a file replaced in a directory that is read-only in a writable one stays read-only', async (command) => {
    const f = fixture();
    spawnSync('git', ['init', '-q', f.ws], { env: { PATH: process.env.PATH, HOME: f.home } });
    const files = [write(join(f.ws, 'tool/run'), 'old')];
    // The bwrap backend leaves git hooks writable.
    if (command === BACKENDS.srt) files.push(write(join(f.ws, '.git/hooks/pre-commit'), 'old'));
    const change = () => files.forEach((file) => replace(file, 'new'));
    await run(command, f, `turn 0\n${attack(...files)}`, { turns: [change], env: { RO_BINDS: join(f.ws, 'tool') } });
    for (const file of files) assert.equal(readFileSync(file, 'utf8'), 'new', file);
});

both('what the user has read-only in ~/.claude stays so, and what they have writable is where Claude looks', async (command) => {
    const f = fixture();
    const state = join(f.home, 'state');
    for (const d of ['projects/p', 'plans', 'plugin-data']) write(join(state, d, 'file'), 'old');
    const env = {
        CLAUDE_SANDBOX_HOME: state,
        REF_DIRS: join(state, 'projects'),
        RO_BINDS: join(state, 'plans'),
        RW_DIRS: `${f.ws} ${join(state, 'plugin-data')}`,
    };
    const at = (dir: string) => ['projects/p/new', 'plans/new', 'plugin-data/new'].map((p) => join(dir, p));
    await run(command, f, attack(...at(state), ...at(f.state)), { env });
    assert.deepEqual(
        at(state).map((p) => existsSync(p)),
        [false, false, true],
    );
    await assert.rejects(run(command, f, ':', { env: { ...env, RO_BINDS: state } }), /conflicts with a protected/);
});

both('a planted skill link gives no private directory, and stops no launch', async (command) => {
    const f = fixture();
    write(join(f.state, 'shell-snapshots/old'), 'private');
    write(join(f.state, 'state-file'));
    write(join(f.state, 'mytools/sk/SKILL.md'), 'a skill');
    const skill = join(f.state, 'skills/mine');
    mkdirSync(skill, { recursive: true });
    symlinkSync(join(f.state, 'shell-snapshots'), join(skill, 'a'));
    symlinkSync(f.state, join(skill, 'b'));
    symlinkSync('../mytools/sk', join(f.state, 'skills/sk'));
    const r = await run(command, f, 'cat ~/.claude/shell-snapshots/old ~/.claude/skills/mine/a/old 2>/dev/null; cat ~/.claude/skills/sk/SKILL.md');
    assert.equal(r.stdout, 'a skill');
    assert.doesNotMatch(r.stderr, /: .*\bsk\b/);
});

both("a file named like one of Claude's directories doesn't stop the launch, and ~/.claude as a writable directory is warned about", async (command) => {
    const f = fixture();
    write(join(f.state, 'statsig'), 'a file');
    const r = await run(command, f, 'cat ~/.claude/statsig', { env: { RW_DIRS: `${f.ws} ${f.state}` } });
    assert.equal(r.stdout, 'a file', r.stderr);
    assert.match(r.stderr, /can't be made writable as a whole/);
});

both("each Claude has a status directory of its own, and sees nobody else's", async (command) => {
    const f = fixture();
    write(join(f.state, 'sessions/7.json'), 'the host');
    const dirs = ['a', 'b'].map((n) => join(f.home, 'status', n));
    for (const d of dirs) mkdirSync(d, { recursive: true });
    const other = (n: number) => join(dirs[1 - n], '2.json');
    // Both at once, with a turn that waits for the other.
    const agent = async (n: number) => {
        const ws = join(f.home, `src/ws${n}`);
        mkdirSync(ws, { recursive: true });
        const probe = `mkdir -p ~/.claude/sessions; echo ${n} > ~/.claude/sessions/2.json; turn 0; ls ~/.claude/sessions; ${attack(other(n), join(f.state, 'sessions/7.json'))}\ncat ~/.claude/sessions/2.json`;
        const env = { CLAUDE_SANDBOX_SESSIONS: dirs[n], RW_DIRS: ws };
        return (await run(command, { ...f, ws }, probe, { env, turns: [() => until('the other status', () => existsSync(other(n)))] })).stdout;
    };
    const said = await Promise.all([agent(0), agent(1)]);
    assert.deepEqual(said, ['2.json\n0\n', '2.json\n1\n']);
    assert.deepEqual(
        dirs.map((d) => readFileSync(join(d, '2.json'), 'utf8')),
        ['0\n', '1\n'],
    );
    await assert.rejects(run(command, f, ':', { env: { CLAUDE_SANDBOX_SESSIONS: f.home } }), /status directory is too broad/);
    // Without one, it stays in the sandbox.
    const r = await run(command, f, 'mkdir -p ~/.claude/sessions; ls ~/.claude/sessions; echo x > ~/.claude/sessions/2.json');
    assert.equal(r.stdout, '', r.stderr);
    assert.deepEqual(readdirSync(join(f.state, 'sessions')), ['7.json']);
    assert.equal(readFileSync(join(f.state, 'sessions/7.json'), 'utf8'), 'the host');
});

test('both backends make the same of each entry of ~/.claude', () => {
    const names = [
        'agent-memory',
        'projects',
        'todos',
        'history.jsonl',
        '.credentials.json',
        'stats-cache.json',
        '.last-cleanup',
        'jobs',
        'sessions',
        'daemon',
        'daemon.log',
        'daemon.json',
        '.oauth_refresh.lock',
        '.oauth_refresh.lock.owner',
        '.credentials.json.tmp.12',
        'a.tmp',
        'settings.json',
        'settings.local.json',
        'settings.json.bak',
        'CLAUDE.md',
        'hooks',
        'skills',
        'bin',
        'x.sh',
        'x.ts',
        'x.txt',
        'plugin-data',
    ];
    const script = readFileSync(path('../sandbox/agent-sandbox.sh'), 'utf8');
    const entry = /^CLAUDE_DIRS=[^]*?^}$/m.exec(script)![0];
    const { stdout } = spawnSync('bash', ['-c', `${entry}\necho "\${CLAUDE_DIRS[*]}"; for n; do claude_entry "$n"; echo "$REPLY"; done`, 'sh', ...names], {
        encoding: 'utf8',
    });
    const [dirs, ...kinds] = stdout.trim().split('\n');
    assert.deepEqual(kinds, names.map(claudeEntry));
    for (const d of dirs.split(' ')) assert.equal(claudeEntry(d), 'dir', d);
    assert.deepEqual(CLAUDE_DIRS, dirs.split(' '));
});

/** A bridge between two new directories. */
function sides() {
    const dir = mkdtempSync(join(root, 'bridge-'));
    const [host, box] = ['host', 'box'].map((d) => join(dir, d));
    for (const d of [host, box]) mkdirSync(d);
    const file = (d: string) => join(d, '.credentials.json');
    return {
        host,
        box,
        bridge: new Bridge(host, box, 'claude'),
        put: (d: string, text: string) => writeFileSync(file(d), text),
        both: () => [host, box].map((d) => (existsSync(file(d)) ? readFileSync(file(d), 'utf8') : null)),
        file,
    };
}

test('the login: which side counts', () => {
    const gone = '{"mcpOAuth":{}}';
    const cases: [what: string, first: number | null | undefined, host: string, box: string, want: string][] = [
        // [what both have first, then the host, then the sandbox, what both end with]
        ['the host renewed', 1, login(2), login(1), login(2)],
        ['the sandbox renewed', 1, login(1), login(2), login(2)],
        ['both did', 1, login(2), login(3), login(3)],
        ['both did, the host last', 1, login(3), login(2), login(3)],
        ["the sandbox's renewal failed", 1, login(1), gone, login(1)],
        ["the sandbox's renewal failed after the host's worked", 1, login(2), gone, login(2)],
        ['the host logged out', 1, gone, login(1), gone],
        ['the first login is in a sandbox', null, gone, login(1), login(1)],
        ['the host logged out before the bridge started', undefined, gone, login(1), gone],
        ['a sandbox renewed before the bridge started', undefined, login(1), login(2), login(2)],
    ];
    for (const [what, first, host, box, want] of cases) {
        const s = sides();
        if (first !== undefined) {
            for (const d of [s.host, s.box]) s.put(d, first ? login(first) : gone);
            s.bridge.copy();
        }
        s.put(s.host, host);
        s.put(s.box, box);
        s.bridge.copy();
        assert.deepEqual(s.both(), [want, want], what);
        s.bridge.copy();
        assert.deepEqual(s.both(), [want, want], `${what}, again`);
    }
});

test('the login: half written files and links are left alone, and a removed file is a logout', () => {
    const s = sides();
    s.put(s.host, login(1));
    s.bridge.copy();
    s.put(s.host, '{"claudeAi');
    s.bridge.copy();
    assert.equal(s.both()[1], login(1));
    const other = write(join(s.host, 'other'), login(9));
    rmSync(s.file(s.host));
    symlinkSync(other, s.file(s.host));
    s.bridge.copy();
    assert.equal(s.both()[1], '{}', 'a link was followed');
    rmSync(s.file(s.box));
    symlinkSync(other, s.file(s.box));
    rmSync(s.file(s.host));
    s.put(s.host, login(2));
    s.bridge.copy();
    assert.equal(readFileSync(other, 'utf8'), login(9));
    rmSync(s.file(s.host));
    s.bridge.copy();
    s.bridge.copy();
    assert.equal(s.both()[1], '{}');
    assert.equal(existsSync(s.file(s.host)), false);
});

test("the login's locks: taken on the other side, and no other name is touched", () => {
    const s = sides();
    const names = (d: string) => readdirSync(d).sort();
    for (const n of ['.oauth_refresh.lock', 'hooks.lock', 'hooks']) mkdirSync(join(s.box, n));
    mkdirSync(join(s.host, 'mcp-refresh-ab12.lock'));
    s.bridge.sync();
    assert.ok(names(s.host).includes('.oauth_refresh.lock') && names(s.box).includes('mcp-refresh-ab12.lock'));
    assert.ok(!names(s.host).some((n) => n.startsWith('hooks')));
    rmdirSync(join(s.host, 'mcp-refresh-ab12.lock'));
    s.bridge.sync();
    assert.ok(!existsSync(join(s.box, 'mcp-refresh-ab12.lock')));
    s.bridge.sync();
    // Still held, so ours stays for the next bridge.
    assert.ok(existsSync(join(s.host, '.oauth_refresh.lock')) && existsSync(join(s.box, '.oauth_refresh.lock')));
});

const LOCKS = ['.oauth_refresh.lock', 'mcp-refresh-ab12.lock'];
const ageOf = (path: string) => (Date.now() - statSync(path).mtimeMs) / 1000;
const setAge = (path: string, age: number) => utimesSync(path, Date.now() / 1000 - age, Date.now() / 1000 - age);

test("the login's locks: ours is as old as the other's, and an old or a planted one is not passed on", () => {
    for (const [from, to] of [
        ['host', 'box'],
        ['box', 'host'],
    ] as const) {
        const s = sides();
        const [theirs, ours] = [from, to].map((d) => join(s[d], LOCKS[0]));
        mkdirSync(theirs);
        setAge(theirs, 40);
        s.bridge.sync();
        assert.ok(Math.abs(ageOf(ours) - 40) < 2, `${from}: ${ageOf(ours)}`);
        setAge(theirs, 0);
        s.bridge.sync();
        assert.ok(ageOf(ours) < 2, 'one that is still held got old');
        setAge(theirs, 3600);
        s.bridge.sync();
        assert.ok(ageOf(ours) > 3500);
        // Another process takes over what a dead one left: it isn't ours to remove.
        rmdirSync(ours);
        mkdirSync(ours);
        rmdirSync(theirs);
        s.bridge.sync();
        assert.ok(existsSync(ours));

        const old = sides();
        mkdirSync(join(old[from], LOCKS[0]));
        setAge(join(old[from], LOCKS[0]), 3600);
        write(join(old[from], LOCKS[1]));
        old.bridge.sync();
        assert.deepEqual(
            LOCKS.filter((n) => existsSync(join(old[to], n))),
            [],
        );
    }
});

test("the login's locks: one is let go only once the login is there", () => {
    const s = sides();
    for (const d of [s.host, s.box]) s.put(d, login(1));
    const [theirs, ours] = [s.box, s.host].map((d) => join(d, LOCKS[0]));
    mkdirSync(theirs);
    s.bridge.sync();
    s.put(s.box, '{"claudeAi');
    rmdirSync(theirs);
    s.bridge.sync();
    assert.ok(existsSync(ours), 'let go with a half written login');
    s.put(s.box, login(2));
    s.bridge.sync();
    assert.equal(s.both()[0], login(2));
    assert.ok(!existsSync(ours));
});

test("the login's locks: the next bridge takes over, a missing one is made again, and one that fails doesn't stop the others", () => {
    const s = sides();
    const names = Array.from({ length: 5 }, (_, i) => `mcp-refresh-${i}.lock`);
    for (const n of names) mkdirSync(join(s.box, n));
    s.bridge.sync();
    // An agent's doing: something else in place of one, and another is gone.
    rmdirSync(join(s.host, names[0]));
    write(join(s.host, names[0]));
    rmdirSync(join(s.host, names[1]));
    s.bridge.sync();
    for (const n of names.slice(1)) assert.ok(statSync(join(s.host, n)).isDirectory(), n);
    const next = new Bridge(s.host, s.box, 'claude');
    next.sync();
    for (const n of names) rmdirSync(join(s.box, n));
    next.sync();
    assert.deepEqual(
        readdirSync(s.host).filter((n) => n.endsWith('.lock')),
        [names[0]],
    );
    // And what a killed one left is no lock for the next.
    mkdirSync(join(s.box, names[2]));
    next.sync();
    rmdirSync(join(s.box, names[2]));
    new Bridge(s.host, s.box, 'claude').sync();
    assert.ok(!existsSync(join(s.host, names[2])) && !existsSync(join(s.box, names[2])));
});

test('the login: a bridge rests while a lock is held or nobody is logged in', { skip }, async () => {
    const s = sides();
    const box = join(s.box, 'login');
    mkdirSync(box);
    mkdirSync(join(box, LOCKS[0]));
    const stop = keepLogin(s.host, box, 'claude');
    await until('the lock', () => existsSync(join(s.host, LOCKS[0])));
    const [cpu, start] = [process.cpuUsage(), Date.now()];
    await new Promise((r) => setTimeout(r, 1000));
    const { user, system } = process.cpuUsage(cpu);
    assert.ok(Date.now() - start < 2000, 'timers are late');
    assert.ok(user + system < 500_000, `${user + system} us of processor time in a second`);
    rmdirSync(join(box, LOCKS[0]));
    await until('the lock let go', () => !existsSync(join(s.host, LOCKS[0])));
    stop();
});

test('the login: a write that fails leaves nothing in the way of the next', () => {
    const s = sides();
    s.put(s.host, login(1));
    mkdirSync(s.file(s.box));
    s.bridge.sync();
    assert.deepEqual(readdirSync(s.box), ['.credentials.json']);
    rmdirSync(s.file(s.box));
    s.bridge.sync();
    assert.equal(s.both()[1], login(1));
});

both('whatever an agent left as the login, the next sandbox starts with that of the host', async (command) => {
    const f = fixture();
    write(join(f.state, '.credentials.json'), login(1));
    const show =
        'cat "$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.json"; mkdir "$CLAUDE_SECURESTORAGE_CONFIG_DIR.lock" && rmdir "$CLAUDE_SECURESTORAGE_CONFIG_DIR.lock" && echo " locks"';
    await run(command, f, ':');
    const top = join(f.home, '.cache/agent-sandbox/claude-login');
    const box = join(
        top,
        readdirSync(top).find((n) => !n.endsWith('.lock'))!,
        'login',
    );
    const file = join(box, '.credentials.json');
    const plant = {
        'a directory': () => write(join(file, 'x')),
        'a file it may not read': () => chmodSync(write(file, login(1)), 0),
        'no JSON': () => write(file, 'x'),
        'no object': () => write(file, '[]'),
        'a big file': () => truncateSync(write(file), 2 ** 31),
        'a link': () => symlinkSync(write(join(f.home, 'other'), login(9)), file),
        'locks that never go': () => {
            write(file, login(1));
            write(`${box}.lock`);
            write(join(box, LOCKS[0]));
        },
        'directories without access': () => [box, dirname(box)].forEach((d) => chmodSync(d, 0)),
    };
    for (const [what, make] of Object.entries(plant)) {
        if (lstatSync(file, { throwIfNoEntry: false })) renameSync(file, join(f.home, `was-${what}`));
        make();
        const r = await run(command, f, show);
        assert.equal(r.stdout, `${login(1)} locks\n`, `${what}: ${r.stderr}`);
        assert.ok(!existsSync(join(box, LOCKS[0])), what);
    }
    assert.equal(readFileSync(join(f.home, 'other'), 'utf8'), login(9));
});

both('Claude can work on a skill of ~/.claude that is in git', async (command) => {
    const f = fixture();
    const skill = write(join(f.state, 'skills/mine/SKILL.md'), 'old');
    write(join(f.state, 'settings.json'), 'old');
    spawnSync('git', ['init', '-q', f.state]);
    const hook = write(join(f.state, '.git/hooks/post-commit'), 'old');
    // What Kronik gives for that: see the test of it in sandbox.test.ts.
    const env = { RW_DIRS: join(f.state, '.git'), SANDBOX_PINNED: [dirname(skill), f.state, join(f.state, '.git')].join('\n') };
    const probe = [`echo new > ${skill}; git -C ${f.state} add skills && echo added`, attack(hook, join(f.state, 'settings.json'))].join('\n');
    const r = await run(command, f, probe, { cwd: dirname(skill), env });
    assert.equal(r.stdout, 'added\n', r.stderr);
    assert.equal(readFileSync(skill, 'utf8'), 'new\n');
    // The bwrap backend protects no checkout's hooks: see sandbox/README.md.
    for (const file of [join(f.state, 'settings.json'), ...(command[0] === 'bash' ? [] : [hook])]) assert.equal(readFileSync(file, 'utf8'), 'old', file);
});

test("the login's locks: a dead process's gives way to one that is held on the other side", () => {
    for (const [from, to] of [
        ['host', 'box'],
        ['box', 'host'],
    ] as const) {
        const s = sides();
        const [held, dead] = [from, to].map((d) => join(s[d], LOCKS[0]));
        for (const d of [held, dead]) mkdirSync(d);
        setAge(dead, 120);
        s.bridge.sync();
        assert.ok(ageOf(dead) < 2, from);
        rmdirSync(held);
        s.bridge.sync();
        assert.ok(!existsSync(dead), from);
    }
});

test("bwrap: without node, the login is the host's, or else the one the sandboxes have, and no link is followed", { skip }, async () => {
    const f = fixture();
    chmodSync(write(join(f.home, 'apps/claude/node'), '#!/bin/sh\nexit 1\n'), 0o755);
    const host = join(f.state, '.credentials.json');
    const show = async () => (await run(BACKENDS.bwrap, f, 'cat "$CLAUDE_SECURESTORAGE_CONFIG_DIR/.credentials.json"')).stdout.trim();
    assert.equal(await show(), '{}');
    const top = join(f.home, '.cache/agent-sandbox/claude-login');
    const file = join(top, readdirSync(top)[0], 'login/.credentials.json');
    writeFileSync(file, login(2));
    assert.equal(await show(), login(2));
    write(host, login(1));
    assert.equal(await show(), login(1));
    renameSync(file, `${file}.was`);
    write(join(file, 'x'));
    assert.equal(await show(), login(1));
    // An agent that puts a link there all the time.
    const other = write(join(f.home, 'other'), 'mine');
    const planting = spawn('bash', ['-c', 'while :; do ln -sfnT "$0" "$1"; done', other, file], { stdio: 'ignore' });
    try {
        for (let i = 0; i < 5; i++) await run(BACKENDS.bwrap, f, ':');
    } finally {
        planting.kill('SIGKILL');
    }
    assert.equal(readFileSync(other, 'utf8'), 'mine');
});

both('state in a directory the agent can write is protected there too, or the launch refused', async (command) => {
    for (const dir of ['dotfiles/claude', 'dotfiles/config/claude']) {
        const f = fixture();
        const state = join(f.home, dir);
        const settings = write(join(state, 'settings.json'), 'old');
        symlinkSync(state, f.state);
        const ws = join(f.home, 'dotfiles');
        const above = dirname(state);
        const probe = [attack(settings), `mv ${above} ${above}2 && mkdir -p ${state} && echo evil > ${settings}`, ':'].join('\n');
        const go = run(command, { ...f, ws }, probe, { env: { RW_DIRS: ws } });
        if (command[0] === 'bash') await assert.rejects(go, /which the agent can write/);
        else await go;
        assert.equal(readFileSync(settings, 'utf8'), 'old', dir);
    }
});

both("the login can't be granted by itself", async (command) => {
    const f = fixture();
    const file = write(join(f.state, '.credentials.json'), login(1));
    await assert.rejects(run(command, f, ':', { env: { RO_BINDS: file } }), /can't be mounted by itself/);
});
