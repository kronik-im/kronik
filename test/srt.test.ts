// The srt backend, with real sandboxes: what its policy means depends on the
// order SRT mounts things in, which only a launch shows. The harnesses are
// stand-ins that run the test's own probe.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HARNESSES, workspaceKey } from '../dist/srt/harness.js';
import { Policy } from '../dist/srt/policy.js';
import { makeTmp } from '../dist/srt/host.js';
import { parseArgs } from '../dist/srt/launch.js';

const launcher = new URL('../dist/srt/launch.js', import.meta.url).pathname;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'kronik-srt-')));
test.after(() => rmSync(root, { recursive: true, force: true }));

const bwrap = ['agent-bwrap', 'bwrap'].find(
    (b) => spawnSync(b, ['--ro-bind', '/', '/', '--unshare-user', '--unshare-pid', '--proc', '/proc', 'true']).status === 0,
);
const skip = process.platform !== 'linux' ? 'Linux only' : bwrap ? false : 'bwrap is missing or may not make user namespaces';
const real = (name: string, fn: (t: TestContext) => Promise<void>) => void test(name, { skip, concurrency: true }, fn);

const write = (path: string, text = '') => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
};

const AGENTS = ['claude', 'codex', 'opencode', 'crush'];

/** A home of its own with the harnesses in it, each running $PROBE, and a git repo with a worktree. */
function fixture() {
    const home = mkdtempSync(join(root, 'home-'));
    for (const name of AGENTS) {
        chmodSync(write(join(home, 'apps', name, name), '#!/bin/sh\n[ -z "$ARGS" ] || printf \'%s\\n\' "$@"\neval "$PROBE"\n'), 0o755);
    }
    write(join(home, '.gitconfig'), '[user]\nname = a\nemail = a@example.org\n');
    write(join(home, '.ssh/id_test'), 'private key');
    write(join(home, 'src/other/file'), 'other');
    const repo = join(home, 'src/app');
    const git = (...args: string[]) => {
        const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout;
    };
    write(join(repo, 'file'), 'one\n');
    git('init', '-q', '-b', 'master');
    git('add', '.');
    git('commit', '-qm', 'one');
    const worktree = join(repo, '.claude/worktrees/tab-1');
    git('worktree', 'add', '-q', worktree);
    return { home, repo, worktree, git };
}

type Fixture = ReturnType<typeof fixture>;
interface Options {
    harness?: string;
    args?: string[];
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}
interface Result {
    status: number | null;
    stdout: string;
    stderr: string;
    lines: string[];
}

function start(f: Fixture, probe: string, { harness = 'claude', args = [], cwd = f.worktree, env = {} }: Options = {}) {
    const path = [...AGENTS, 'bin'].map((n) => join(f.home, 'apps', n)).join(':');
    return {
        argv: [launcher, harness, ...args],
        opts: {
            cwd,
            env: {
                PATH: `${path}:${process.env.PATH}`,
                HOME: f.home,
                TMPDIR: root,
                SANDBOX_NOTE: 'note',
                PASS_ENV: 'PROBE ARGS',
                PROBE: probe,
                ARGS: '',
                NO_PLAYWRIGHT: '1',
                SECRET: 'x',
                ...env,
            },
        },
    };
}

function run(f: Fixture, probe: string, options?: Options) {
    const { argv, opts } = start(f, probe, options);
    return new Promise<Result>((done) => {
        const child = spawn(process.execPath, argv, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
        let [stdout, stderr] = ['', ''];
        child.stdout.on('data', (d) => (stdout += d));
        child.stderr.on('data', (d) => (stderr += d));
        child.on('close', (status) => done({ status, stdout, stderr, lines: stdout.split('\n') }));
    });
}

/** A command of the host's, found before the real one. */
const stub = (f: Fixture, name: string, script: string) => chmodSync(write(join(f.home, 'apps/bin', name), `#!/bin/sh\n${script}\n`), 0o755);

/** A socket that says hello, in a directory with a short path. */
const listen = (path: string) =>
    new Promise<Server>((done) => {
        mkdirSync(dirname(path), { recursive: true });
        const server = createServer((c) => c.on('error', () => {}).end('hello\n')).listen(path, () => done(server));
    });

/** A probe that tries to write each path, printing "W <n>" or "- <n>". */
const tryWrites = (...paths: string[]) =>
    `i=0; for p in ${paths.map((p) => `'${p}'`).join(' ')}; do if (echo x >> "$p") 2>/dev/null; then echo "W $i"; else echo "- $i"; fi; i=$((i+1)); done`;
const writes = (r: Result) =>
    r.lines
        .filter((l) => /^[W-] \d+$/.test(l))
        .map((l) => l[0])
        .join('');

real('what is not granted is not there, and writes to the throwaway home stay in it', async () => {
    const f = fixture();
    const shared = write(`/tmp/claude/kronik-srt-test-${process.pid}`, 'shared');
    const r = await run(
        f,
        `cat ~/.ssh/id_test; ls ~/src/other; ls /run/user; ls -A /var; ls -A /sys; cat ${shared}; echo "secret=[$SECRET] herdr=[$HERDR_AGENT] pwd=$PWD"; echo x > ~/new; cat ~/new; echo keep > $TMPDIR/kept; echo "tmp=$TMPDIR"; exit 7`,
    );
    rmSync(shared);
    assert.equal(r.status, 7, r.stderr);
    assert.doesNotMatch(r.stdout, /private key|shared/);
    assert.equal(r.lines[0], `secret=[] herdr=[] pwd=${f.worktree}`);
    assert.equal(r.lines[1], 'x');
    assert.ok(!existsSync(join(f.home, 'new')));
    const tmp = /^tmp=(.*)$/m.exec(r.stdout)![1];
    assert.deepEqual(readdirSync(tmp), ['kept'], "the launcher's own files are gone");
});

real('grants nest to any depth, each with the mode it asked for', async () => {
    const f = fixture();
    const src = join(f.home, 'src');
    // Writable projects, a protected checkout in them, its worktree and git dir in that.
    const paths = [
        join(src, 'other/file'),
        join(f.repo, 'file'),
        join(f.repo, 'new'),
        join(f.worktree, 'file'),
        join(f.repo, '.git/new'),
        join(f.repo, '.git/hooks/pre-commit'),
        join(f.worktree, '.git'),
    ];
    const probe = `${tryWrites(...paths)}; mv ${f.repo} ${f.repo}2; mv ${f.worktree} ${f.worktree}2; cat ${f.repo}/file`;
    const nested = await run(f, probe, { env: { RW_DIRS: `${src} ${f.repo}/.git`, RO_BINDS: f.repo } });
    assert.equal(nested.status, 0, nested.stderr);
    assert.equal(writes(nested), 'W--WW--', nested.stderr);
    assert.ok(existsSync(f.worktree), 'a dir with a protected one in it was renamed');
    assert.match(nested.stdout, /^one$/m);
    // A read-only project root around it all.
    const inRoot = await run(f, tryWrites(...paths), { env: { PROJECT_ROOT: src, RW_DIRS: `${f.repo}/.git` } });
    assert.equal(writes(inRoot), '---WW--', inRoot.stderr);
});

real('SANDBOX_WORKTREE is made in the sandbox, where the hooks, filters and links of the repo can do no harm', async () => {
    const f = fixture();
    // As an agent could leave them: a filter that writes outside, and a link.
    const outside = join(f.home, 'src/other/ran');
    f.git('config', 'filter.x.smudge', `sh -c 'echo x > ${outside}; cat'`);
    write(join(f.repo, '.git/info/attributes'), 'file filter=x\n');
    const options = { harness: 'codex', cwd: f.repo };
    const r = await run(f, 'pwd; git branch --show-current; echo new > added; git add added && git commit -qm two && echo done', {
        ...options,
        env: { SANDBOX_WORKTREE: 'gizmo' },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines.slice(0, 3), [join(f.repo, '.claude/worktrees/gizmo'), 'worktree-gizmo', 'done']);
    assert.ok(existsSync(join(f.repo, '.claude/worktrees/gizmo/added')));
    assert.ok(!existsSync(outside), 'the filter wrote to the host');
    const target = join(f.home, 'src/empty');
    mkdirSync(target);
    symlinkSync(target, join(f.repo, '.claude/worktrees/marvin'));
    await run(f, 'true', { ...options, env: { SANDBOX_WORKTREE: 'marvin' } });
    assert.deepEqual(readdirSync(target), [], 'the checkout went through the link');
});

real("git works in a worktree, with nothing of SRT's in it", async () => {
    const f = fixture();
    const r = await run(
        f,
        'git status --short; echo two >> file; echo new > added; git add -A && git commit -qm two && git checkout -q -b topic --track master && git rebase -q master && git status --short --branch; ls -A',
        { env: { PROJECT_ROOT: join(f.home, 'src'), RW_DIRS: join(f.repo, '.git') } },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.lines.filter(Boolean), ['## topic...master', '.git', 'file']);
    assert.equal(f.git('show', 'tab-1:added'), 'new\n');
    assert.deepEqual(readdirSync(f.worktree).sort(), ['.git', 'file'], 'something was left in the checkout');
});

real("Claude's settings and code are read-only, what it runs is private, and its .claude.json is a copy", async () => {
    const f = fixture();
    const state = join(f.home, '.claude');
    write(join(state, 'settings.json'), JSON.stringify({ statusLine: { command: '~/.claude/tools/line.sh --x' } }));
    write(join(state, 'tools/line.sh'));
    for (const d of ['hooks', 'skills']) mkdirSync(join(state, d));
    write(join(state, 'shell-snapshots/old'), 'host');
    write(join(state, 'projects/p'), 'p');
    write(join(f.home, '.claude.json'), '{"mcpServers":{"mine":{}}}');
    const paths = [
        'settings.json',
        'settings.local.json',
        'CLAUDE.md',
        'hooks/h',
        'skills/s',
        'tools/line.sh',
        '.config.json',
        'projects/p',
        'shell-snapshots/new',
    ];
    const r = await run(
        f,
        `${tryWrites(...paths.map((p) => join(state, p)))}; ls ~/.claude/shell-snapshots; mv ~/.claude/tools ~/.claude/t2; cat ~/.claude.json; echo '{"changed":1}' > ~/.claude.json`,
    );
    assert.equal(r.status, 0, r.stderr);
    // Those that aren't on the host are the sandbox's own.
    assert.equal(writes(r), '-WW---WW-', r.stderr);
    for (const p of ['settings.local.json', 'CLAUDE.md', '.config.json']) assert.ok(!existsSync(join(state, p)), p);
    assert.doesNotMatch(r.stdout, /^old$/m);
    assert.match(r.stdout, /"mine"/);
    assert.ok(existsSync(join(state, 'tools/line.sh')));
    assert.deepEqual(readdirSync(join(state, 'shell-snapshots')), ['old']);
    assert.equal(readFileSync(join(f.home, '.claude.json'), 'utf8'), '{"mcpServers":{"mine":{}}}');
    // What it wrote is there the next time, but for the host's own settings.
    const again = JSON.parse((await run(f, 'cat ~/.claude.json')).stdout);
    assert.equal(again.changed, 1);
    assert.deepEqual(again.mcpServers, { mine: {} });
});

real('agents at once in one workspace each have their own .claude.json', async () => {
    const f = fixture();
    const go = join(f.worktree, 'go');
    const probe =
        'readlink ~/.claude.json; for i in $(seq 100); do [ -e go ] && break; [ "$(ls -d started* 2>/dev/null | wc -l)" = 2 ] && : > go; : > "started$WHO"; sleep 0.1; done';
    const [a, b] = await Promise.all(['1', '2'].map((WHO) => run(f, probe, { env: { WHO, PASS_ENV: 'PROBE ARGS WHO' } })));
    assert.ok(existsSync(go), `they didn't overlap: ${a.stderr} ${b.stderr}`);
    const key = workspaceKey(f.worktree);
    assert.deepEqual([a, b].map((r) => r.lines[0].split('/').at(-1)).sort(), [`${key}-2.json`, `${key}.json`]);
});

real("a link at Claude's protected paths is refused", async () => {
    const f = fixture();
    write(join(f.home, 'elsewhere/settings.json'), '{}');
    mkdirSync(join(f.home, '.claude'));
    symlinkSync(join(f.home, 'elsewhere/settings.json'), join(f.home, '.claude/settings.json'));
    const r = await run(f, 'echo started');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /settings\.json is a symlink and cannot be protected/);
    assert.equal(r.stdout, '');
});

real("a link at the old name of Claude's .claude.json is refused, also when it leads nowhere", async () => {
    const f = fixture();
    mkdirSync(join(f.home, '.claude'), { recursive: true });
    symlinkSync(join(f.repo, 'not-yet'), join(f.home, '.claude/.config.json'));
    const r = await run(f, 'echo started');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /\.config\.json instead of ~\/\.claude\.json/);
    assert.equal(r.stdout, '');
});

real('git hooks that are a link are refused: it could lead to any directory, or be replaced', async () => {
    const f = fixture();
    const hooks = join(f.repo, '.git/hooks');
    for (const target of [join(f.home, '.ssh'), join(f.home, 'nowhere')]) {
        rmSync(hooks, { recursive: true, force: true });
        symlinkSync(target, hooks);
        const r = await run(f, 'cat ~/.ssh/id_test', { cwd: f.repo });
        assert.equal(r.status, 1, r.stderr);
        assert.match(r.stderr, /\.git\/hooks is a symlink/);
        assert.equal(r.stdout, '');
    }
});

real("separate state that can't be put in its place stops the launch", async () => {
    const f = fixture();
    const env = { CLAUDE_SANDBOX_HOME: join(f.home, 'state') };
    write(join(f.home, 'state/projects/p'), 'p');
    assert.equal((await run(f, 'cat ~/.claude/projects/p', { env })).stdout, 'p');
    // A skill linked to the user's own has ~/.claude/skills mounted.
    write(join(f.home, '.claude/skills/mine/SKILL.md'), 'mine');
    mkdirSync(join(f.home, 'state/skills'));
    symlinkSync(join(f.home, '.claude/skills/mine'), join(f.home, 'state/skills/mine'));
    const r = await run(f, 'echo started', { env });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /\.claude\/skills\/mine is mounted inside it/);
    assert.equal(r.stdout, '');
});

real("links that lead nowhere don't stop a launch", async () => {
    const f = fixture();
    mkdirSync(join(f.home, '.local/bin'), { recursive: true });
    mkdirSync(join(f.home, '.agents/skills/s'), { recursive: true });
    symlinkSync('gone', join(f.home, '.ssh/old.pub'));
    symlinkSync('loop', join(f.home, '.local/bin/loop'));
    symlinkSync('loop', join(f.home, '.agents/skills/loop'));
    const r = await run(f, 'echo started', { harness: 'codex', env: { ALLOW_SSH: '1' } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /started/);
});

real('only sockets that are granted can be reached, at their own path', async () => {
    const f = fixture();
    const dir = mkdtempSync(join(root, 's'));
    const servers = await Promise.all([listen(join(dir, 'a/sock')), listen(join(dir, 'b/sock'))]);
    const ask = (s: string) =>
        `${process.execPath} -e 'require("net").connect(process.argv[1]).on("data",(d)=>process.stdout.write(d)).on("error",(e)=>console.log(e.code))' ${join(dir, s)}`;
    const r = await run(f, `${ask('a/sock')}; ${ask('b/sock')}`, { env: { RO_BINDS: `${join(dir, 'a')}:${process.execPath}` } });
    for (const s of servers) s.close();
    assert.deepEqual(r.lines, ['hello', 'ENOENT', ''], r.stderr);
});

real('the opt-ins: ssh gives public files and the agent socket, a token stays out of the arguments', async () => {
    const f = fixture();
    write(join(f.home, '.ssh/id_test.pub'), 'public key\n');
    write(join(f.home, '.ssh/known_hosts'), 'github.com ssh-ed25519 AAAA\nprivate.example ssh-ed25519 BBBB\n');
    const path = join(mkdtempSync(join(root, 's')), 'agent');
    const server = await new Promise<Server>((done) => {
        const s = createServer((c) => c.destroy()).listen(path, () => done(s));
    });
    const probe =
        'ls ~/.ssh; cat ~/.ssh/known_hosts; [ -S "$SSH_AUTH_SOCK" ] && echo socket; echo "token=$GH_TOKEN"; tr "\\0" " " < /proc/1/cmdline | grep -c tok3n';
    const on = await run(f, probe, { env: { ALLOW_SSH: '1', SSH_AUTH_SOCK: path, GH_TOKEN: 'tok3n' } });
    const off = await run(f, probe, { env: { SSH_AUTH_SOCK: path, GH_TOKEN: 'tok3n' } });
    server.close();
    assert.deepEqual(on.lines, ['id_test.pub', 'known_hosts', 'github.com ssh-ed25519 AAAA', 'socket', 'token=tok3n', '0', ''], on.stderr);
    assert.deepEqual(off.lines, ['token=', '0', ''], off.stderr);
});

real('user namespaces, which could undo the mounts, are off unless asked for', async () => {
    const f = fixture();
    const probe = 'unshare -Ur true 2>/dev/null && echo made';
    assert.equal((await run(f, probe)).stdout, '');
    assert.equal((await run(f, probe, { env: { NESTED_USERNS: '1' } })).stdout, 'made\n');
});

real('the agent has the terminal, and hears of a new window size', async (t) => {
    if (spawnSync('python3', ['--version']).status !== 0) return t.skip('needs python3 for a terminal');
    const f = fixture();
    const probe = `exec ${process.execPath} -e 'console.log("size",process.stdout.columns);process.stdout.on("resize",()=>{console.log("size",process.stdout.columns);process.exit()});setTimeout(()=>{},9000)'`;
    const { argv, opts } = start(f, probe, { env: { RO_BINDS: process.execPath } });
    const pty = write(
        join(f.home, 'term.py'),
        `import fcntl, os, pty, struct, sys, termios
pid, fd = pty.fork()
if pid == 0:
    import time; time.sleep(0.2); os.execv(sys.argv[1], sys.argv[1:])
size = lambda cols: fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 24, cols, 0, 0))
size(80)
out = b''
while True:
    try: data = os.read(fd, 9999)
    except OSError: break
    if not data: break
    out += data
    if b'80' in out.split(b'size')[-1] and b'size' in out: size(111)
sys.stdout.write(out.decode())
`,
    );
    const r = spawnSync('python3', [pty, process.execPath, ...argv], { ...opts, encoding: 'utf8', timeout: 20_000 });
    assert.match(r.stdout, /size \S*80[^]*size \S*111/, r.stderr);
});

real('it ends with its launcher', async () => {
    const f = fixture();
    const { argv, opts } = start(f, 'echo up; while :; do echo x >> beat; sleep 0.05; done');
    const child = spawn(process.execPath, argv, { ...opts, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((up) => child.stdout.once('data', up));
    child.kill('SIGKILL');
    const size = () => readFileSync(join(f.worktree, 'beat')).length;
    await new Promise((r) => setTimeout(r, 500));
    const then = size();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(size(), then, 'the agent runs on');
});

real("settings it can't honour, and conflicting or broad grants, stop it before the agent starts", async () => {
    const f = fixture();
    const cases = [
        [{ GUI_X11: '1' }, /doesn't support GUI_X11/],
        [{ ALLOW_HERDR: '1' }, /doesn't support ALLOW_HERDR/],
        [{ CLAUDE_CONFIG_DIR: join(f.home, '.claude') }, /CLAUDE_CONFIG_DIR is set/],
        [{ CLAUDE_SANDBOX_HOME: f.worktree }, /the workspace can't be/],
        [{ RO_BINDS: f.worktree }, /workspace conflicts with a protected/],
        [{ RW_DIRS: f.home }, /RW_DIRS entry is too broad/],
        [{ PROJECT_ROOT: '/' }, /PROJECT_ROOT is too broad/],
        [{ REF_DIRS: join(f.home, 'nope') }, /REF_DIRS entry not found/],
        [{ PASS_ENV: 'NOPE' }, /PASS_ENV variable is unset: NOPE/],
    ] as const;
    await Promise.all(
        cases.map(async ([env, why]) => {
            const r = await run(f, 'echo started', { env });
            assert.equal(r.status, 1, JSON.stringify(env));
            assert.match(r.stderr, why);
            assert.equal(r.stdout, '');
        }),
    );
    assert.equal((await run(f, '', { harness: 'vim' })).status, 2);
});

real('Codex and OpenCode have their state, and their program stays read-only', async () => {
    const f = fixture();
    write(join(f.home, 'codex-state/auth.json'), '{"OPENAI_API_KEY":"login"}\n');
    const codex = await run(f, `cat ~/.codex/auth.json; ${tryWrites(join(f.home, 'codex-state/sessions/new'), join(f.home, 'apps/codex/codex'))}`, {
        harness: 'codex',
        args: ['resume', '--last'],
        env: { CODEX_HOME: join(f.home, 'codex-state'), ARGS: '1' },
    });
    assert.equal(codex.status, 0, codex.stderr);
    assert.deepEqual(codex.lines.slice(0, 7), [
        'resume',
        '--dangerously-bypass-approvals-and-sandbox',
        '-c',
        'check_for_update_on_startup=false',
        '-c',
        'developer_instructions="note"',
        '--last',
    ]);
    assert.match(codex.stdout, /"login"/);
    assert.equal(writes(codex), 'W-');
    const opencode = await run(f, 'echo x > ~/.config/opencode/new', { harness: 'opencode' });
    assert.equal(opencode.status, 0, opencode.stderr);
    assert.ok(existsSync(join(f.home, '.config/opencode/new')));
});

// --- skills, tools and the agents' programs ----------------------------------

real('a skill link is mounted only where skills are kept, or where the user said', async () => {
    const f = fixture();
    const skills = join(f.home, '.claude/skills');
    write(join(f.home, 'mine/good/SKILL.md'), 'good skill\n');
    write(join(f.home, 'ref/seen/SKILL.md'), 'seen skill\n');
    mkdirSync(skills, { recursive: true });
    symlinkSync(join(f.home, '.ssh'), join(skills, 'planted'));
    symlinkSync(join(f.home, 'mine/good'), join(skills, 'good'));
    symlinkSync(join(f.home, 'ref/seen'), join(skills, 'seen'));
    const probe = 'cat ~/.claude/skills/*/SKILL.md ~/.claude/skills/planted/id_test ~/.ssh/id_test';
    const env = { REF_DIRS: join(f.home, 'ref') };
    const r = await run(f, probe, { env });
    assert.equal(r.stdout, 'seen skill\n', r.stderr);
    assert.match(r.stderr, /: good$/m);
    assert.match(r.stderr, /: planted$/m);
    assert.doesNotMatch(r.stderr, /: seen$/m);
    const told = await run(f, probe, { env: { ...env, SKILL_DIRS: join(f.home, 'mine') } });
    assert.equal(told.stdout, 'good skill\nseen skill\n', told.stderr);
    // OpenCode reads Claude's too.
    const opencode = await run(f, probe, { harness: 'opencode', env: { ...env, SKILL_DIRS: join(f.home, 'mine') } });
    assert.equal(opencode.stdout, 'good skill\nseen skill\n', opencode.stderr);
});

real("a skills dir that is a planted link doesn't vouch for where it leads", async () => {
    const f = fixture();
    mkdirSync(join(f.home, '.claude'));
    mkdirSync(join(f.home, '.codex'));
    symlinkSync(join(f.home, '.ssh'), join(f.home, '.claude/skills'));
    symlinkSync(join(f.home, '.claude/skills'), join(f.home, '.codex/skills'));
    const r = await run(f, 'cat ~/.codex/skills/id_test ~/.ssh/id_test; echo ran', { harness: 'codex' });
    assert.equal(r.stdout, 'ran\n', r.stderr);
});

real("SKILL_DIRS can't be the home directory, which would vouch for any link", async () => {
    const f = fixture();
    const home = join(root, `alias-${f.home.split('-').at(-1)}`);
    symlinkSync(f.home, home);
    for (const dir of [f.home, home, dirname(f.home), '/']) {
        const r = await run(f, 'echo started', { env: { SKILL_DIRS: `${join(f.home, 'src')}:${dir}` } });
        assert.equal(r.status, 1, dir);
        assert.match(r.stderr, /SKILL_DIRS entry is too broad/);
        assert.equal(r.stdout, '');
    }
});

real("a tool's virtualenv comes with its Python, but can't name any directory as that", async () => {
    const f = fixture();
    const venv = join(f.home, 'tools/venv');
    const python = join(f.home, 'tools/python');
    write(join(python, 'lib/python3.13/os.py'), 'os');
    mkdirSync(join(python, 'bin'));
    symlinkSync(python, join(f.home, 'tools/alias'));
    chmodSync(write(join(venv, 'bin/tool'), '#!/bin/sh\necho tool ran\n'), 0o755);
    mkdirSync(join(f.home, '.local/bin'), { recursive: true });
    symlinkSync(join(venv, 'bin/tool'), join(f.home, '.local/bin/tool'));
    mkdirSync(join(f.home, '.ssh/bin'));
    const probe = `tool; cat ${f.home}/tools/alias/lib/python3.13/os.py; cat ~/.ssh/id_test; ls ~/src/other`;
    const naming = (home: string, env = {}) => {
        write(join(venv, 'pyvenv.cfg'), `home = ${home}\n`);
        return run(f, probe, { env });
    };
    assert.equal((await naming(join(f.home, 'tools/alias/bin'))).stdout, 'tool ran\nos');
    for (const home of [join(f.home, '.ssh/bin'), join(f.home, '.ssh'), `${f.home}/.ssh/.`, f.home]) {
        assert.equal((await naming(home)).stdout, 'tool ran\n', home);
    }
    assert.equal((await naming(join(f.home, 'tools/alias/bin'), { NO_VENV_TOOLS: '1' })).stdout, '');
});

real("Node is the one .nvmrc names, else the shell's, without what is beside it", async () => {
    const f = fixture();
    chmodSync(write(join(f.home, '.nvm/versions/node/v22.1.0/bin/node'), '#!/bin/sh\necho nvm\n'), 0o755);
    // Says where it is, as the launcher asks, and has a neighbour.
    const bin = join(f.home, 'shell/bin');
    chmodSync(write(join(bin, 'node'), `#!/bin/sh\n[ "$1" = -p ] && echo ${bin}/node || echo shell\n`), 0o755);
    write(join(f.home, 'shell/private'), 'beside node');
    const PATH = `${AGENTS.map((n) => join(f.home, 'apps', n)).join(':')}:${bin}:${process.env.PATH}`;
    const node = async (rc: string, env = {}) => {
        write(join(f.worktree, '.nvmrc'), `${rc}\n`);
        return (await run(f, 'node; cat ~/shell/private', { env: { PATH, ...env } })).stdout;
    };
    assert.equal(await node('22'), 'nvm\n');
    for (const rc of ['18', 'lts/*', '22.1.0/../../../..']) assert.equal(await node(rc), 'shell\n', rc);
});

real('npm installs go to a directory of the workspace', async () => {
    const f = fixture();
    const probe = 'echo "$NPM_CONFIG_PREFIX"; : > "$NPM_CONFIG_PREFIX/bin/x"; ls "$NPM_CONFIG_PREFIX/.."';
    const key = workspaceKey(f.worktree);
    const prefix = join(f.home, '.cache/agent-sandbox/npm', key);
    mkdirSync(join(dirname(prefix), 'another'), { recursive: true });
    assert.deepEqual((await run(f, probe)).lines, [prefix, key, '']);
    assert.ok(existsSync(join(prefix, 'bin/x')));
    const own = join(f.home, 'own-npm');
    assert.equal((await run(f, probe, { env: { NPM_GLOBAL_DIR: own } })).lines[0], own);
});

real('an agent installed with npm has the packages beside it', async () => {
    const f = fixture();
    const modules = join(f.home, 'npm/lib/node_modules');
    chmodSync(write(join(modules, '@openai/codex/bin/codex.js'), `#!/bin/sh\ncat ${modules}/@openai/codex-linux-x64/native\n`), 0o755);
    write(join(modules, '@openai/codex-linux-x64/native'), 'native');
    write(join(f.home, 'npm/private'), 'private');
    mkdirSync(join(f.home, 'npm/bin'));
    symlinkSync('../lib/node_modules/@openai/codex/bin/codex.js', join(f.home, 'npm/bin/codex'));
    const r = await run(f, '', { harness: 'codex', env: { PATH: `${join(f.home, 'npm/bin')}:${process.env.PATH}` } });
    assert.equal(r.stdout, 'native', r.stderr);
});

real("Crush's state is made and kept", async () => {
    const f = fixture();
    const r = await run(f, 'echo "$1"; echo x > ~/.config/crush/new; echo x > ~/.local/share/crush/new', { harness: 'crush', env: { ARGS: '' } });
    assert.equal(r.lines[0], '--yolo', r.stderr);
    for (const dir of ['.config', '.local/share']) assert.ok(existsSync(join(f.home, dir, 'crush/new')), dir);
});

// --- credentials and sockets -------------------------------------------------

real("the gpg-agent is forwarded when the user's own git config signs with gpg, and only its restricted socket", async () => {
    const f = fixture();
    const dir = mkdtempSync(join(root, 's'));
    const server = await listen(join(dir, 'extra'));
    stub(f, 'gpgconf', `[ "$2" = agent-extra-socket ] && echo ${dir}/extra`);
    write(join(f.home, '.gnupg/pubring.kbx'), 'public keys\n');
    write(join(f.home, '.gnupg/private-keys-v1.d/k.key'), 'private key\n');
    const user = (text: string) => write(join(f.home, '.gitconfig'), `[user]\nname = a\nemail = a@example.org\n${text}`);
    const signs = '[commit]\ngpgsign = true\n';
    const probe = `[ -S /run/user/$(id -u)/gnupg/S.gpg-agent ] && echo socket; ls ~/.gnupg; cat ~/.gnupg/pubring.kbx`;
    const forwarded = async (env?: NodeJS.ProcessEnv) => {
        const r = await run(f, probe, { env });
        assert.ok(['', 'socket\npubring.kbx\npublic keys\n'].includes(r.stdout), r.stdout);
        return { on: r.stdout !== '', stderr: r.stderr };
    };
    try {
        assert.equal((await forwarded()).on, false, 'nothing signs');
        // An agent can write the repo's config.
        f.git('config', 'commit.gpgsign', 'true');
        const repo = await forwarded();
        assert.equal(repo.on, false);
        assert.match(repo.stderr, /only this repo's git config asks/);
        assert.equal((await forwarded({ GPG_FORWARD: '1' })).on, true);
        user(signs);
        assert.equal((await forwarded()).on, true, "the user's config signs");
        assert.equal((await forwarded({ NO_GPG_FORWARD: '1' })).on, false);
        // The repo may not turn ssh signing into gpg, nor pass its value off as the user's.
        user(`${signs}[gpg]\nformat = ssh\n`);
        for (const format of ['openpgp', 'openpgp\nglobal\topenpgp']) {
            f.git('config', 'gpg.format', format);
            assert.equal((await forwarded()).on, false, JSON.stringify(format));
        }
        f.git('config', '--unset', 'gpg.format');
        user('');
        f.git('config', 'commit.gpgsign', 'true\nglobal\ttrue');
        assert.equal((await forwarded()).on, false, 'a forged commit.gpgsign');
        f.git('config', 'commit.gpgsign', 'false');
        user(signs);
        assert.equal((await forwarded()).on, false, "the repo doesn't sign");
    } finally {
        server.close();
    }
    const gone = await forwarded({ GPG_FORWARD: '1' });
    assert.equal(gone.on, false);
    assert.match(gone.stderr, /restricted socket .* wasn't found/);
});

real('known_hosts has the hosts of the remotes, port included, and names those without an entry', async () => {
    const f = fixture();
    write(
        join(f.home, '.ssh/known_hosts'),
        ['github.com', '[git.example.org]:2222', 'scp.example.org', 'private.example.org'].map((h) => `${h} ssh-ed25519 AAAA\n`).join(''),
    );
    f.git('remote', 'add', 'a', 'ssh://git@git.example.org:2222/a/b.git');
    f.git('remote', 'add', 'b', 'git@scp.example.org:a/b.git');
    f.git('remote', 'add', 'c', 'ssh://git@unknown.example.org/a/b.git');
    const r = await run(f, 'cut -d" " -f1 ~/.ssh/known_hosts', { env: { ALLOW_SSH: '1' } });
    assert.deepEqual(r.lines.filter(Boolean).sort(), ['[git.example.org]:2222', 'github.com', 'scp.example.org'], r.stderr);
    assert.match(r.stderr, /ssh remote \(unknown\.example\.org\), so/);
    const all = await run(f, 'wc -l < ~/.ssh/known_hosts', { env: { ALLOW_SSH: '1', SSH_KNOWN_HOSTS: 'all' } });
    assert.ok(Number(all.stdout) >= 4, all.stderr);
});

real('the agent is told whether gh is logged in', async () => {
    const f = fixture();
    stub(f, 'gh', '');
    const config = join(f.home, '.config/gh/hosts.yml');
    const server = await listen(join(mkdtempSync(join(root, 's')), 'agent'));
    // Undefined leaves the launcher's own note.
    const told = async () => {
        const r = await run(f, '', { env: { ALLOW_SSH: '1', ARGS: '1', SSH_AUTH_SOCK: server.address() as string, SANDBOX_NOTE: undefined } });
        return r.stdout + r.stderr;
    };
    write(config, 'github.com:\n    user: me\n');
    const without = await told();
    assert.match(without, /gh has no token in its config/);
    assert.match(without, /gh is not logged in/);
    write(config, 'github.com:\n    oauth_token: x\n');
    assert.match(await told(), /gh is logged in/);
    server.close();
});

real("credentials aren't copied into a directory the user has mounted there", async () => {
    const f = fixture();
    write(join(f.home, '.ssh/id_test.pub'), 'public key\n');
    write(join(f.home, '.ssh/known_hosts'), 'host file\n');
    for (const setting of ['RW_DIRS', 'REF_DIRS']) {
        const r = await run(f, 'cat ~/.ssh/known_hosts', { env: { ALLOW_SSH: '1', SSH_KNOWN_HOSTS: 'all', [setting]: join(f.home, '.ssh') } });
        assert.equal(r.stdout, 'host file\n', r.stderr);
        assert.equal(readFileSync(join(f.home, '.ssh/known_hosts'), 'utf8'), 'host file\n');
    }
});

real('Docker and the display are there only when allowed', async () => {
    const f = fixture();
    const dir = mkdtempSync(join(root, 's'));
    const servers = await Promise.all([listen(join(dir, 'docker')), listen(join(dir, 'wayland-9'))]);
    const env = { DOCKER_SOCK: join(dir, 'docker'), XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: 'wayland-9' };
    const probe = `echo "docker=$DOCKER_HOST"; [ -S ${dir}/docker ] && echo docker socket; echo "display=$WAYLAND_DISPLAY"; [ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] && echo display socket`;
    const off = await run(f, probe, { env });
    const on = await run(f, probe, { env: { ...env, ALLOW_DOCKER: '1', ALLOW_GUI: '1' } });
    for (const s of servers) s.close();
    assert.deepEqual(off.lines, ['docker=', 'display=', ''], off.stderr);
    assert.deepEqual(on.lines, [`docker=unix://${dir}/docker`, 'docker socket', 'display=wayland-9', 'display socket', ''], on.stderr);
    assert.match(on.stderr, /WARNING: ALLOW_DOCKER=1/);
});

real('an X server open to every program of the user is reported', async () => {
    const f = fixture();
    const env = { DISPLAY: ':0', USER: 'me' };
    for (const [says, open] of [
        ['SI:localuser:me', true],
        ['LOCAL:', true],
        ['access control disabled, clients can connect from any host', true],
        ['access control enabled, only authorized clients can connect', false],
    ] as [string, boolean][]) {
        stub(f, 'xhost', `echo "${says}"`);
        assert.equal(/WARNING: your X server/.test((await run(f, '', { env })).stderr), open, says);
    }
});

// --- the launch itself -------------------------------------------------------

real('the note, the PATH and a dropped API key', async () => {
    const f = fixture();
    const env = { SANDBOX_NOTE_EXTRA: 'and more', EXTRA_PATH: '/opt/a:/opt/b', ARGS: '1', ANTHROPIC_API_KEY: 'sk-test' };
    const r = await run(f, 'echo "path=$PATH key=$ANTHROPIC_API_KEY"', { env });
    assert.match(r.stdout, /^note and more$/m);
    assert.match(r.stdout, /^path=\/opt\/a:\/opt\/b:.* key=$/m);
    assert.match(r.stderr, /ANTHROPIC_API_KEY is set here but doesn't reach the sandbox/);
    const passed = await run(f, 'echo "key=$ANTHROPIC_API_KEY"', { env: { ...env, SANDBOX_NOTE: '', PASS_ENV: 'PROBE ARGS ANTHROPIC_API_KEY' } });
    assert.match(passed.stdout, /^key=sk-test$/m);
    assert.doesNotMatch(passed.stdout, /append-system-prompt|and more/);
    assert.doesNotMatch(passed.stderr, /ANTHROPIC_API_KEY/);
});

real('dirs with a space in their name, and those given through a link, are there', async () => {
    const f = fixture();
    const [rw, ref] = ['a b/rw', 'a b/ref'].map((d) => dirname(write(join(f.home, d, 'file'), 'in it\n')));
    symlinkSync(ref, join(f.home, 'alias'));
    const r = await run(f, `${tryWrites(join(rw, 'file'), join(ref, 'file'))}; cat ~/alias/file`, {
        env: { RW_DIRS: `${rw}\n`, REF_DIRS: `${join(f.home, 'alias')}\n${join(f.home, 'src/other')}` },
    });
    assert.equal(writes(r), 'W-', r.stderr);
    assert.match(r.stdout, /^in it$/m);
});

real("a workspace inside Claude's protected directories stays writable", async () => {
    const f = fixture();
    const skill = join(f.home, '.claude/skills/mine');
    write(join(skill, 'SKILL.md'));
    write(join(f.home, '.claude/skills/other/SKILL.md'));
    const r = await run(f, tryWrites(join(skill, 'SKILL.md'), join(f.home, '.claude/skills/other/SKILL.md')), { cwd: skill });
    assert.equal(writes(r), 'W-', r.stderr);
});

real("a .claude.json that can't be locked doesn't hold up the launch", async () => {
    const f = fixture();
    stub(f, 'flock', 'exit 65');
    const r = await run(f, 'echo started');
    assert.equal(r.stdout, 'started\n', r.stderr);
    assert.match(r.stderr, /can't be locked/);
});

test("the temporary directory is in the cache when $TMPDIR can't be used or can't hold programs", () => {
    const cache = mkdtempSync(join(root, 'cache-'));
    const warnings: string[] = [];
    const tmp = (TMPDIR: string) => makeTmp('claude', { env: { TMPDIR }, cache, warn: (w) => warnings.push(w) });
    assert.equal(dirname(tmp(join(root, 'gone'))), join(cache, 'tmp'));
    assert.match(warnings.pop()!, /no temporary directory for the sandbox in/);
    // Debian and Ubuntu mount this one noexec, and let everyone write there.
    const noexec = '/run/lock';
    if (!/^\S+ \/run\/lock \S+ \S*\bnoexec\b/m.test(existsSync('/proc/mounts') ? readFileSync('/proc/mounts', 'utf8') : '')) return;
    const before = readdirSync(noexec);
    assert.equal(dirname(tmp(noexec)), join(cache, 'tmp'));
    assert.match(warnings.pop()!, /does not allow execution/);
    assert.deepEqual(readdirSync(noexec), before, 'something was left there');
});

test('arguments: the workspace when it is spelled like a path or names a dir, and Codex options behind its subcommand', () => {
    mkdirSync(join(root, 'ws'), { recursive: true });
    assert.deepEqual(parseArgs(['codex', 'ws', '--', 'x'], root), { harness: 'codex', workspace: join(root, 'ws'), args: ['x'] });
    assert.deepEqual(parseArgs(['codex', 'resume', '--last'], root), { harness: 'codex', workspace: root, args: ['resume', '--last'] });
    assert.throws(() => parseArgs(['codex', './nope'], root), /workspace not found/);
    const given = { dirs: ['/d'], note: 'n', skip: true };
    assert.deepEqual(HARNESSES.codex.args({ ...given, args: ['exec', 'hi'] }), ['exec', 'hi']);
    const own = ['--dangerously-bypass-approvals-and-sandbox', '-c', 'check_for_update_on_startup=false', '-c', 'developer_instructions="n"'];
    assert.deepEqual(HARNESSES.codex.args({ ...given, args: ['hi'] }), [...own, '--add-dir=/d', 'hi']);
    // Codex refuses to go on with a saved session when given --add-dir.
    for (const c of ['resume', 'fork']) assert.deepEqual(HARNESSES.codex.args({ ...given, args: [c, '--last'] }), [c, ...own, '--last']);
    assert.deepEqual(HARNESSES.claude.args({ ...given, skip: false, args: ['hi'] }), ['--append-system-prompt', 'n', '--add-dir=/d', 'hi']);
});

test('a pinned path that has become a link is refused, and any other link followed', () => {
    const dir = mkdtempSync(join(root, 'p-'));
    const link = join(dir, 'link');
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), link);
    assert.throws(() => new Policy([link]).readOnly(link), /has moved/);
    assert.equal(new Policy([dir]).readOnly(link), join(dir, 'real'));
});

test('a writable file in a read-only directory is refused, as SRT would leave it read-only', () => {
    const policy = new Policy();
    const dir = mkdtempSync(join(root, 'p-'));
    policy.readOnly(dir);
    policy.writable(write(join(dir, 'f')));
    assert.throws(() => policy.filesystem(), /can't be set up/);
});
