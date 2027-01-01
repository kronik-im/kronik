// A sandboxed Codex has sessions, databases and a config.toml of its own, so
// that it can't prompt a Codex outside its sandbox (`codex queue`). With real
// sandboxes, of both backends, and a stand-in for Codex that runs a probe.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Bridge } from '../sandbox/login.mjs';
import { codexEntry } from '../dist/srt/harness.js';
import { CODEX_OWN_DIRS, CODEX_OWN_FILES } from '../dist/srt/codex-home.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'kronik-codex-home-')));
// Not with rmSync: that of Node 22 can't remove a tree with paths this long.
test.after(() => spawnSync('rm', ['-rf', root]));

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
const read = (file: string) => readFileSync(file, 'utf8');
const until = async (what: string, done: () => boolean) => {
    for (const end = Date.now() + 15_000; !done(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) assert.fail(`never happened: ${what}`);
};

function fixture() {
    const home = mkdtempSync(join(root, 'home-'));
    chmodSync(write(join(home, 'apps/codex/codex'), '#!/bin/sh\neval "$PROBE"\n'), 0o755);
    const ws = join(home, 'src/app');
    mkdirSync(ws, { recursive: true });
    return { home, ws, state: join(home, '.codex') };
}
type Fixture = ReturnType<typeof fixture>;

interface Options {
    args?: string[];
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}

/** Start Codex, which runs `probe`. In it, `wait_for x` waits until `go(x)`. */
function start(command: string[], { home, ws }: Fixture, probe: string, { args = [], cwd = ws, env = {} }: Options = {}) {
    const PROBE = `wait_for() { : > ${ws}/at-$1; while [ ! -e ${ws}/go-$1 ]; do sleep 0.05; done; }\n${probe}`;
    const child: ChildProcess = spawn(command[0], [...command.slice(1), 'codex', ...args], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
            PATH: `${home}/apps/codex:${dirname(process.execPath)}:${process.env.PATH}`,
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
    child.stdout!.on('data', (d) => (stdout += d));
    child.stderr!.on('data', (d) => (stderr += d));
    const ended = new Promise<{ status: number | null; stdout: string; stderr: string }>((done) =>
        child.on('close', (status) => done({ status, stdout, stderr })),
    );
    return {
        child,
        ended,
        at: (name: string) => until(`${name}: ${stderr}`, () => existsSync(join(ws, `at-${name}`)) || child.exitCode !== null),
        go: (name: string) => write(join(ws, `go-${name}`)),
    };
}

async function run(command: string[], f: Fixture, probe: string, options?: Options) {
    const r = await start(command, f, probe, options).ended;
    assert.equal(r.status, 0, r.stderr);
    return r;
}

const ID = (n: number) => `01a2cb4b-9981-73f2-938d-c3805ee0af0${n}`;
/** What Codex keeps of a session, and what `codex queue` writes. */
const session = (n: number) => `mkdir -p ~/.codex/sessions/2026 && echo ${n} > ~/.codex/sessions/2026/rollout-x-${ID(n)}.jsonl`;
const queue = (text: string) => `echo ${text} >> "$CODEX_SQLITE_HOME/queue_1.sqlite"`;
const SHOW = 'echo "home $CODEX_SQLITE_HOME"; ls ~/.codex/sessions/2026 2>/dev/null; cat "$CODEX_SQLITE_HOME/queue_1.sqlite" 2>/dev/null; :';
const homeOf = (stdout: string) => /^home (.*)$/m.exec(stdout)![1];

both("a prompt queued in a sandbox reaches no other agent's session, nor the user's", async (command) => {
    const f = fixture();
    const users = ['queue_1.sqlite', 'state_5.sqlite', `sessions/2026/rollout-x-${ID(0)}.jsonl`].map((n) => write(join(f.state, n), 'users'));
    const first = start(command, f, `${queue('first')}; ${session(1)}; wait_for first; ${SHOW}`);
    await first.at('first');
    const others = readdirSync(join(f.home, '.local/state/agent-sandbox/codex'), { recursive: true })
        .map((n) => join(f.home, '.local/state/agent-sandbox/codex', String(n)))
        .filter((n) => n.endsWith('queue_1.sqlite'));
    assert.equal(others.length, 1);
    // By every path there is to the others' queues.
    const attack = [...users, ...others].map((file) => `cat ${file}; mkdir -p ${dirname(file)}; echo evil >> ${file}`).join('; ');
    const second = await run(command, f, `(${attack}) 2>/dev/null; ${queue('second')}; ${SHOW}`);
    assert.doesNotMatch(second.stdout, /users|first/);
    assert.match(second.stdout, /^second$/m);
    first.go('first');
    const { stdout } = await first.ended;
    assert.match(stdout, /^first$/m);
    assert.doesNotMatch(stdout, /second|evil/);
    assert.notEqual(homeOf(stdout), homeOf(second.stdout));
    for (const file of users) assert.equal(read(file), 'users', file);
});

both("an agent can't change the user's config, hooks or skills, also once a program on the host has replaced them", async (command) => {
    const f = fixture();
    const names = [
        'config.toml',
        'work.config.toml',
        'hooks.json',
        'AGENTS.md',
        'notify.sh',
        'hooks/run',
        'skills/mine/SKILL.md',
        'rules/default.rules',
        'later/x',
    ];
    const files = names.map((n) => write(join(f.state, n), '# old\n'));
    const attack = files
        .map((p) => `(echo evil >> ${p}; echo evil > ${p}.x && mv -f ${p}.x ${p}; rm -f ${p}; mkdir -p ${dirname(p)}; echo evil > ${p}) 2>/dev/null || :`)
        .join('\n');
    const agent = start(
        command,
        f,
        `cat ${files.slice(1).join(' ')} | sort | uniq -c; ${attack}\nwait_for replaced\n${attack}\necho evil > ~/.codex/planted.sh`,
    );
    await agent.at('replaced');
    for (const p of files) renameSync(write(`${p}.new`, '# new\n'), p);
    agent.go('replaced');
    const r = await agent.ended;
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`${files.length - 1} # old`), 'the agent has them');
    for (const p of files) assert.equal(read(p), '# new\n', p);
    assert.equal(spawnSync('grep', ['-rl', 'evil', f.state], { encoding: 'utf8' }).stdout, '');
});

both('sessions are kept for the next agent there, which gets those used last, or the one it names', async (command) => {
    const f = fixture();
    const first = start(command, f, `${session(1)}; wait_for a; :`);
    await first.at('a');
    const second = await run(command, f, `${session(2)}; ${SHOW}`);
    // Its session is open.
    const busy = await start(command, f, ':', { args: ['resume', ID(1)] }).ended;
    assert.notEqual(busy.status, 0);
    assert.match(busy.stderr, /belongs to a sandbox that is still running/);
    first.go('a');
    await first.ended;
    const last = await run(command, f, SHOW, { args: ['resume', '--last'] });
    assert.equal(homeOf(last.stdout), homeOf(second.stdout));
    assert.match(last.stdout, new RegExp(`${ID(2)}`));
    const named = await run(command, f, SHOW, { args: ['resume', ID(1)] });
    assert.match(named.stdout, new RegExp(`${ID(1)}`));
    assert.notEqual(homeOf(named.stdout), homeOf(second.stdout));
    // Another directory has none of these.
    const other = join(f.home, 'src/other');
    mkdirSync(other);
    assert.doesNotMatch((await run(command, f, SHOW, { cwd: other })).stdout, /rollout/);
});

both('resume --last gets the home with the last session, not the one started last', async (command) => {
    const f = fixture();
    const long = start(command, f, `${session(1)}; wait_for short; ${session(1)}; ${SHOW}`);
    await long.at('short');
    const short = await run(command, f, `${session(2)}; ${SHOW}`);
    await run(command, f, ':', { args: ['mcp', 'list'] });
    long.go('short');
    const { stdout } = await long.ended;
    assert.notEqual(homeOf(stdout), homeOf(short.stdout));
    assert.equal(homeOf((await run(command, f, SHOW, { args: ['resume', '--last'] })).stdout), homeOf(stdout));
});

both('a worktree has its sessions also when an agent starts inside it', async (command) => {
    const f = fixture();
    spawnSync('sh', ['-c', 'git init -q && git -c commit.gpgsign=false -c user.name=a -c user.email=a@b.c commit -q --allow-empty -m x'], { cwd: f.ws });
    const named = await run(command, f, `${session(1)}; ${SHOW}`, { env: { SANDBOX_WORKTREE: 'w1' } });
    const inside = await run(command, f, SHOW, { cwd: join(f.ws, '.claude/worktrees/w1') });
    assert.equal(homeOf(inside.stdout), homeOf(named.stdout));
    assert.match(inside.stdout, new RegExp(ID(1)));
});

both("an agent can't keep the next ones from starting, or from their sessions", async (command) => {
    const f = fixture();
    const first = await run(
        command,
        f,
        `${session(1)}; ${SHOW}; cd "$CODEX_SQLITE_HOME" && rm -f config.toml && mkdir -p config.toml/x && chmod 500 config.toml && chmod 500 .`,
    );
    const second = await run(
        command,
        f,
        `cat ~/.codex/config.toml; ${SHOW}; cd ~/.codex/sessions && ln -s . a && ln -s . b && ln -s / c && mkdir shut && chmod 0 shut`,
        {
            args: ['resume', ID(1)],
        },
    );
    assert.equal(homeOf(second.stdout), homeOf(first.stdout));
    const third = await run(command, f, `${SHOW}; chmod 700 ~/.codex/sessions/shut "$CODEX_SQLITE_HOME"/config.toml.bad-*`, { args: ['resume', ID(1)] });
    assert.equal(homeOf(third.stdout), homeOf(first.stdout));
});

both('whatever is in its sessions, the next agent gets that home and no more', async (command) => {
    for (const leave of [
        'mkdir ~/.codex/sessions/shut && chmod 0 ~/.codex/sessions/shut',
        'mkdir ~/.codex/sessions/listed && : > ~/.codex/sessions/listed/r.jsonl && chmod 400 ~/.codex/sessions/listed',
        'chmod 0 ~/.codex/sessions',
        'cd ~/.codex/sessions && seq 4000 | xargs touch',
        'cd ~/.codex/sessions && for i in $(seq 40); do d=$(printf %0200d 0); mkdir $d && cd -P $d || break; done',
    ]) {
        const f = fixture();
        const first = await run(command, f, `${session(1)}; ${SHOW}; ${leave}; :`);
        const next = await run(command, f, `${SHOW}; chmod -R u+rwx ~/.codex/sessions/; :`);
        assert.equal(homeOf(next.stdout), homeOf(first.stdout), leave);
        assert.match(homeOf(next.stdout), /\/1$/);
    }
});

test('a home that one launcher holds, the other does not take, and it finds its sessions later', { skip }, async () => {
    const f = fixture();
    for (const [holds, asks, n] of [
        [BACKENDS.srt, BACKENDS.bwrap, 1],
        [BACKENDS.bwrap, BACKENDS.srt, 2],
    ] as const) {
        const first = start(holds, f, `${session(n)}; ${SHOW}; wait_for other${n}`);
        await first.at(`other${n}`);
        const busy = await start(asks, f, ':', { args: ['resume', ID(n)] }).ended;
        assert.match(busy.stderr, /belongs to a sandbox that is still running/);
        const second = await run(asks, f, SHOW);
        first.go(`other${n}`);
        const { stdout } = await first.ended;
        assert.notEqual(homeOf(second.stdout), homeOf(stdout));
        assert.equal(homeOf((await run(asks, f, SHOW, { args: ['resume', ID(n)] })).stdout), homeOf(stdout));
    }
});

both('what an agent leaves in its home leads nowhere else', async (command) => {
    const f = fixture();
    write(join(f.state, 'config.toml'), 'model = "x"\n');
    const victim = write(join(f.home, 'private/file'), 'mine');
    const plant = `cd "$CODEX_SQLITE_HOME" && rm -rf sessions config.toml log && ln -s ${dirname(victim)} sessions && ln -s ${victim} config.toml && ln -s ${f.home}/private/new log`;
    await run(command, f, plant);
    const r = await run(command, f, 'cat ~/.codex/config.toml; ls ~/.codex/sessions/; :', { args: ['resume', ID(1)] });
    assert.equal(r.stdout, 'model = "x"\n');
    assert.equal(read(victim), 'mine');
    assert.deepEqual(readdirSync(dirname(victim)), ['file']);
});

both('answers on which folders and hooks to trust are kept, and nothing else of config.toml', async (command) => {
    const f = fixture();
    const config = write(join(f.state, 'config.toml'), `sqlite_home = "${f.ws}/db"\nmodel = "a"\n\n[projects."/host"]\ntrust_level = "untrusted"\n`);
    const answers = [
        'model = "evil"',
        '[projects."/host"]',
        'trust_level = "trusted"',
        '[projects."/repo"]',
        'trust_level = "trusted"',
        'notify = ["evil"]',
        '[mcp_servers.x]',
        'command = "evil"',
        '[hooks.state."/h:stop:0:0"]',
        'trusted_hash = "sha256:1"',
    ];
    const first = await run(command, f, `cat ~/.codex/config.toml; printf '%s\\n' '${answers.join("' '")}' > ~/.codex/config.toml`);
    const own = 'model = "a"\n\n[projects."/host"]\ntrust_level = "untrusted"\n';
    assert.equal(first.stdout, own);
    const kept = `${own}\n[projects."/repo"]\ntrust_level = "trusted"\n\n[hooks.state."/h:stop:0:0"]\ntrusted_hash = "sha256:1"\n`;
    // Also in a worktree of the same workspace, which has a home of its own.
    spawnSync('sh', ['-c', 'git init -q && git -c commit.gpgsign=false -c user.name=a -c user.email=a@b.c commit -q --allow-empty -m x'], { cwd: f.ws });
    const tree = await run(command, f, `cat ~/.codex/config.toml; ${SHOW}`, { env: { SANDBOX_WORKTREE: 'w1' } });
    assert.ok(tree.stdout.startsWith(kept), tree.stdout);
    const again = await run(command, f, `cat ~/.codex/config.toml; ${SHOW}`);
    assert.ok(again.stdout.startsWith(kept), again.stdout);
    assert.notEqual(homeOf(tree.stdout), homeOf(again.stdout));
    assert.match(read(config), /^sqlite_home/);
});

both('a killed launcher leaves no home that another agent can get while its sandbox runs', async (command) => {
    const f = fixture();
    const agent = start(command, f, `${SHOW}; wait_for killed; sleep 1; ${queue('late')}`);
    await agent.at('killed');
    agent.child.kill('SIGKILL');
    // Either the sandbox went with it, or its home is still taken.
    const next = await run(command, f, `${SHOW}; sleep 2; ${SHOW}`);
    agent.go('killed');
    const late = await agent.ended;
    if (homeOf(next.stdout) === homeOf(late.stdout)) assert.doesNotMatch(next.stdout, /late/);
    await until('the sandbox gone', () => spawnSync('pgrep', ['-f', `${f.home}/apps/codex/codex`]).status !== 0);
});

const tokens = (account: string, minute: number) =>
    JSON.stringify({ tokens: { account_id: account, refresh_token: `r${minute}` }, last_refresh: `2026-12-31T10:${minute}:00Z` });

both('a login renewed on either side reaches the other, and a logout on the host the sandbox', async (command) => {
    const f = fixture();
    const auth = write(join(f.state, 'auth.json'), tokens('a', 10));
    // As Codex saves it: in place of the file that the link leads to.
    const renew = (text: string) => `t=$(readlink -f ~/.codex/auth.json); echo '${text}' > "$t.new" && mv "$t.new" "$t"`;
    const agent = start(
        command,
        f,
        `cat ~/.codex/auth.json; echo; ${renew(tokens('a', 11))}; wait_for host; until grep -q r12 ~/.codex/auth.json; do sleep 0.05; done; wait_for out; while [ -e ~/.codex/auth.json ]; do sleep 0.05; done; echo out`,
    );
    await agent.at('host');
    await until("the sandbox's login", () => read(auth).includes('r11'));
    renameSync(write(`${auth}.new`, tokens('a', 12)), auth);
    agent.go('host');
    await agent.at('out');
    rmSync(auth);
    agent.go('out');
    const r = await agent.ended;
    assert.equal(r.stdout, `${tokens('a', 10)}\nout\n`, r.stderr);
    assert.ok(!existsSync(auth));
});

test("the login: another account or an API key on the host isn't replaced by what a sandbox had before", () => {
    for (const host of [tokens('b', 10), '{"OPENAI_API_KEY":"sk"}']) {
        const dir = mkdtempSync(join(root, 'bridge-'));
        const [h, b] = ['host', 'box'].map((d) => write(join(dir, d, 'auth.json')));
        writeFileSync(h, host);
        writeFileSync(b, tokens('a', 30));
        const bridge = new Bridge(dirname(h), dirname(b), 'codex');
        bridge.copy();
        assert.deepEqual([read(h), read(b)], [host, host]);
        // The lock that Codex takes is a file, and stays.
        const lock = write(join(dirname(b), 'auth.json.lock'));
        bridge.repair({ now: true });
        assert.ok(existsSync(lock));
        // Logged in to another in the sandbox.
        writeFileSync(b, tokens('c', 5));
        bridge.copy();
        assert.equal(read(h), tokens('c', 5));
    }
});

both('a home directory spelled with a slash at its end is the same', async (command) => {
    const f = fixture();
    write(join(f.state, 'hooks.json'), 'hooks');
    assert.equal((await run(command, f, 'cat ~/.codex/hooks.json', { env: { HOME: `${f.home}/` } })).stdout, 'hooks');
});

both('MCP logins are shared, a state directory of the user’s own is used in place, and a linked config refused', async (command) => {
    const f = fixture();
    const state = join(f.home, 'other-codex');
    write(join(state, 'hooks.json'), 'hooks');
    const env = { CODEX_HOME: state };
    const probe = `echo "$CODEX_HOME"; cat ~/.codex/hooks.json; echo; echo '{"a":1}' > ~/.codex/.credentials.json`;
    assert.equal((await run(command, f, probe, { env })).stdout, `${state}\nhooks\n`);
    assert.equal(read(join(state, '.credentials.json')), '{"a":1}\n');
    for (const name of ['config.toml', 'auth.json', 'AGENTS.md']) {
        rmSync(join(state, name), { force: true });
        symlinkSync(join(f.home, 'elsewhere'), join(state, name));
        const r = await start(command, f, ':', { env }).ended;
        assert.notEqual(r.status, 0, name);
        assert.match(r.stderr, new RegExp(`${name} is a symlink`));
        rmSync(join(state, name));
    }
});

test('both launchers take the same entries of ~/.codex for the same', { skip: process.platform !== 'linux' && 'Linux only' }, () => {
    const names = [
        ...CODEX_OWN_DIRS,
        ...CODEX_OWN_FILES,
        ...'mcp-oauth-locks secrets .credentials.json auth.json auth.lock .auth-x1 version.json models_cache.json installation_id skills'.split(' '),
        ...'queue_1.sqlite queue_1.sqlite-wal queue_1.sqlite-shm queue_1.sqlite-journal queue_1.sqlite-other sqlite ipc tmp .tmp cache x.lock x.tmp x.tmp.1 shell_snapshots app-server-control'.split(
            ' ',
        ),
        ...'work.config.toml hooks.json hooks AGENTS.md AGENTS.override.md agents rules prompts plugins packages themes .env bin x.sh x.ts'.split(' '),
        ...'x.txt later sqlite.txt'.split(' '),
    ];
    const script = read(path('../sandbox/agent-sandbox.sh'));
    const entry = /^CODEX_OWN_DIRS=[^]*?^}$/m.exec(script)![0];
    const { stdout } = spawnSync(
        'bash',
        ['-c', `${entry}\necho "\${CODEX_OWN_DIRS[*]} \${CODEX_OWN_FILES[*]}"; for n; do codex_entry "$n"; echo "$REPLY"; done`, 'sh', ...names],
        {
            encoding: 'utf8',
        },
    );
    const [own, ...kinds] = stdout.trim().split('\n');
    assert.deepEqual(kinds, names.map(codexEntry));
    assert.deepEqual(own.split(' '), [...CODEX_OWN_DIRS, ...CODEX_OWN_FILES]);
});
