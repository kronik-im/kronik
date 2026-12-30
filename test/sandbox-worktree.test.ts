import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { worktreeOption } from '../dist/sandbox.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'kronik-worktree-')));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const kronik = fileURLToPath(new URL('../bin/kronik.js', import.meta.url));
const script = (path: string, body: string) => {
    writeFileSync(path, `#!${process.execPath}\n${body}`);
    chmodSync(path, 0o755);
    return path;
};
const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.org', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
};

let n = 0;
/**
 * A workspace with the agents bender and gizmo, a repo, and `run(tab, args)`
 * for `kronik sandbox` there. `agents` are the tabs with a running agent.
 */
function world({ agents = [] }: { agents?: string[] } = {}) {
    const dir = join(root, `w${++n}`);
    const at = (p: string) => join(dir, p);
    mkdirSync(at('config'), { recursive: true });
    mkdirSync(at('home'));
    writeFileSync(at('config/config.json'), JSON.stringify({ workspaces: { Test: { room: 'r@c.example.org' } } }));
    const accounts = ['bender', 'gizmo'].map((nick, i) => {
        const name = `test-tab-${i + 1}`;
        writeFileSync(at(`${name}.json`), JSON.stringify({ nick, mode: 'bot', policy: { rooms: ['r@c.example.org'] } }));
        return { name, config: at(`${name}.json`), jid: `${name}@example.org` };
    });
    const tabs = ['w1:t1', 'w1:t2', 'w1:t3'].map((tab_id) => ({ tab_id, workspace_id: 'w1', label: 'x' }));
    const panes = tabs.flatMap(({ tab_id }) =>
        ['a', 'b'].map((p) => ({
            pane_id: `${tab_id}${p}`,
            tab_id,
            workspace_id: 'w1',
            agent: agents.includes(`${tab_id}${p}`) ? 'claude' : null,
        })),
    );
    script(
        at('herdr'),
        `const w = ${JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'Test' }], tabs, panes })};
        const [noun, verb, id] = process.argv.slice(2);
        const r = verb === 'list' ? { [noun + 's']: w[noun + 's'] }
            : verb === 'get' ? { [noun]: w[noun + 's'].find((x) => x[noun + '_id'] === id) }
            : { process_info: { shell_pid: 1, foreground_processes: [{ pid: 1 }] } };
        console.log(JSON.stringify({ result: r }));`,
    );
    script(
        at('converse'),
        `if (process.argv[2] === 'accounts') for (const a of ${JSON.stringify(accounts)}) console.log(JSON.stringify(a)); else process.exit(1);`,
    );
    const standIn = script(
        at('stand-in'),
        `require('fs').writeFileSync(${JSON.stringify(at('record'))}, JSON.stringify({ argv: process.argv.slice(2), account: process.env.CONVERSE_ACCOUNT, shared: process.env.SANDBOX_SHARED_OWN, worktree: process.env.SANDBOX_WORKTREE }));`,
    );
    const repo = at('repo');
    git('init', '-q', repo);
    git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'x');
    const run = (tab: string, args: string[], { cwd = repo, env = {} } = {}) => {
        rmSync(at('record'), { force: true });
        const r = spawnSync(process.execPath, [kronik, 'sandbox', ...args], {
            cwd,
            encoding: 'utf8',
            env: {
                PATH: process.env.PATH,
                HOME: at('home'),
                KRONIK_SANDBOX_SCRIPT: standIn,
                HERDR_ENV: '1',
                HERDR_BIN_PATH: at('herdr'),
                HERDR_TAB_ID: tab,
                HERDR_PANE_ID: `${tab}a`,
                KRONIK_CONVERSE_BIN: at('converse'),
                KRONIK_CONFIG_DIR: at('config'),
                KRONIK_STATE_DIR: at('state'),
                KRONIK_RUNTIME_DIR: at('run'),
                XDG_STATE_HOME: at('xdg'),
                ...env,
            },
        });
        const got = existsSync(at('record')) ? JSON.parse(readFileSync(at('record'), 'utf8')) : null;
        return { ...r, argv: got?.argv, name: got?.shared.split('/').at(-1), worktreeName: got?.worktree };
    };
    const setTab = (tab: string, account: string, age = 0) => {
        mkdirSync(at('state/agents'), { recursive: true });
        writeFileSync(join(at('state/agents'), `${encodeURIComponent(`${tab}a`)}.json`), JSON.stringify({ account, at: Date.now() - age }));
    };
    const stateFile = (key: string) => join(at('state'), `${key}.json`);
    const setState = (key: string, value: unknown) => {
        mkdirSync(join(stateFile(key), '..'), { recursive: true });
        writeFileSync(stateFile(key), JSON.stringify(value));
    };
    const state = (key: string) => (existsSync(stateFile(key)) ? JSON.parse(readFileSync(stateFile(key), 'utf8')) : null);
    return { repo, run, setTab, setState, state, worktree: (name: string) => join(repo, '.claude/worktrees', name) };
}

test('worktreeOption: -w with or without a name, only before --, and the arguments without it', () => {
    const read = (...argv: string[]) => {
        const o = worktreeOption(argv, root);
        return o && [o.name, ...o.before, ...o.after];
    };
    assert.deepEqual(read('claude', '-w'), [null]);
    assert.deepEqual(read('claude', '-w', '--model', 'opus'), [null, '--model', 'opus']);
    assert.deepEqual(read('claude', '-w', 'gizmo', '--resume'), ['gizmo', '--resume']);
    assert.deepEqual(read('claude', '--model', 'opus', '--worktree=gizmo'), ['gizmo', '--model', 'opus']);
    assert.deepEqual(read('claude', '-wgizmo'), ['gizmo']);
    assert.deepEqual(read('codex', 'resume', '-w', '--last'), [null, 'resume', '--last']);
    // As without -w, a leading -- only ends Kronik's own arguments.
    assert.deepEqual(read('claude', '-w', '--', '--resume'), [null, '--resume']);
    assert.deepEqual(read('claude', '-w', '--model', 'opus', '--', 'hi'), [null, '--model', 'opus', '--', 'hi']);
    // Only a workspace right after the harness is one.
    assert.deepEqual(read('claude', '-w', 'gizmo', 'fix src/foo.js'), ['gizmo', 'fix src/foo.js']);
    assert.deepEqual(read('claude', root, '-w', 'gizmo', '--', '--resume'), ['gizmo', '--resume']);
    assert.throws(() => read('claude', './typo', '-w'), /workspace not found/);
    assert.equal(read('claude', '--', '--worktree', 'gizmo'), null);
    assert.equal(read('claude', '--resume'), null);
    assert.throws(() => read('claude', '-w', ''), /empty/);
    assert.throws(() => read('claude', '--worktree='), /empty/);
});

test("a bare -w is the worktree of the tab's agent, the same one each time", () => {
    const w = world();
    const first = w.run('w1:t1', ['claude', '-w', '--model', 'opus']);
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(first.argv, ['claude', w.repo, '--', '--worktree', 'bender', '--model', 'opus']);
    assert.match(first.stderr, /starting as bender, in the worktree bender/);
    assert.deepEqual(w.run('w1:t1', ['claude', '-w']).argv, ['claude', w.repo, '--', '--worktree', 'bender']);
    assert.deepEqual(w.run('w1:t2', ['claude', '-w']).argv.at(-1), 'gizmo');
    // Where -w stood, so that an option before it doesn't take what follows.
    const variadic = w.run('w1:t1', ['claude', '--allowedTools', 'Bash', '-w', 'spike', 'run the tests']);
    assert.deepEqual(variadic.argv.slice(3), ['--allowedTools', 'Bash', '--worktree', 'spike', 'run the tests']);
});

test('the main checkout is the workspace, from a subdirectory or another worktree too', () => {
    const w = world();
    mkdirSync(join(w.repo, 'sub'));
    git('-C', w.repo, 'worktree', 'add', '-q', w.worktree('old'));
    for (const cwd of [join(w.repo, 'sub'), w.worktree('old')]) {
        for (const harness of ['claude', 'codex']) assert.equal(w.run('w1:t1', [harness, '-w'], { cwd }).argv[1], w.repo);
    }
    assert.equal(w.run('w1:t1', ['claude', w.worktree('old'), '-w'], { cwd: root }).argv[1], w.repo);
    // Claude may have a hook that makes one without git.
    assert.equal(w.run('w1:t1', ['claude', '-w'], { cwd: root }).argv[1], root);
});

test('for another harness the backend makes the worktree, and nothing is made on the host', () => {
    const w = world();
    const r = w.run('w1:t1', ['codex', 'resume', '-w', '--last']);
    assert.deepEqual(r.argv, ['codex', w.repo, '--', 'resume', '--last'], r.stderr);
    assert.equal(r.worktreeName, 'bender');
    assert.ok(!existsSync(w.worktree('bender')));
    assert.equal(w.run('w1:t1', ['opencode', '-w', 'spike']).worktreeName, 'spike');
    // Not for Claude, nor left over from the caller's shell.
    assert.equal(w.run('w1:t1', ['claude', '-w'], { env: { SANDBOX_WORKTREE: 'x' } }).worktreeName, undefined);
});

test("an agent's name makes the tab that agent, and another name is only the worktree's", () => {
    const w = world();
    assert.equal(w.run('w1:t1', ['claude', '-w', 'gizmo']).name, 'gizmo');
    // From then on, it is.
    assert.equal(w.run('w1:t1', ['claude']).name, 'gizmo');
    // A tab that was one agent becomes the other, and frees its name.
    assert.equal(w.run('w1:t1', ['claude', '-w', 'bender']).name, 'bender');
    const other = w.run('w1:t2', ['claude', '-w', 'spike']);
    assert.equal(other.name, 'gizmo');
    assert.equal(other.argv.at(-1), 'spike');
});

test('an agent that runs in another tab is refused, and the tab stays as it was', () => {
    const w = world({ agents: ['w1:t2a'] });
    w.setTab('w1:t1', 'test-tab-1');
    w.setTab('w1:t2', 'test-tab-2', 3_600_000);
    const r = w.run('w1:t1', ['claude', '-w', 'gizmo']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /can't start as gizmo/);
    assert.equal(r.argv, undefined);
    assert.equal(w.run('w1:t1', ['claude']).name, 'bender');
});

test('nor can one be taken that is starting, before Herdr shows it, in a tab that had its name for long', () => {
    const w = world();
    w.setTab('w1:t2', 'test-tab-2', 3_600_000);
    assert.equal(w.run('w1:t2', ['claude', '-w']).name, 'gizmo');
    assert.match(w.run('w1:t1', ['claude', '-w', 'gizmo']).stderr, /can't start as gizmo/);
});

test('an agent that has exited gives its name up to the tab that asks for it', () => {
    const w = world();
    w.setTab('w1:t2', 'test-tab-2', 3_600_000);
    assert.equal(w.run('w1:t1', ['claude', '-w', 'gizmo']).name, 'gizmo');
    assert.equal(w.run('w1:t2', ['claude']).name, 'bender');
});

test('-w works in a split beside a running agent, as an agent of its own, but not as the one beside it', () => {
    const w = world({ agents: ['w1:t1a'] });
    w.setTab('w1:t1', 'test-tab-1', 3_600_000);
    const split = { env: { HERDR_PANE_ID: 'w1:t1b' } };
    assert.match(w.run('w1:t1', ['claude', '-w', 'bender'], split).stderr, /can't start as bender/);
    const r = w.run('w1:t1', ['claude', '-w'], split);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([r.name, r.argv.at(-1)], ['gizmo', 'gizmo']);
    // The same pane again is a restart.
    assert.equal(w.run('w1:t1', ['claude', '-w'], split).name, 'gizmo');
    assert.equal(w.run('w1:t1', ['claude', '-w', 'gizmo'], split).name, 'gizmo');
    // Nor while the one beside it is starting, before Herdr shows it.
    const starting = world();
    assert.equal(starting.run('w1:t1', ['claude', '-w']).name, 'bender');
    assert.match(starting.run('w1:t1', ['claude', '-w', 'bender'], split).stderr, /can't start as bender/);
});

test("a start leaves the account's run alone: it may be that of an agent in another pane", () => {
    const w = world({ agents: ['w1:t1b'] });
    w.setTab('w1:t1', 'test-tab-1', 3_600_000);
    w.setState('runs/test-tab-1', { since: 1, pane: 'w1:t1b', tab: 'w1:t1' });
    w.setState('handoffs/test-tab-1/test-tab-2', true);
    assert.equal(w.run('w1:t1', ['claude', '--', '--version']).name, 'bender');
    assert.deepEqual(w.state('runs/test-tab-1'), { since: 1, pane: 'w1:t1b', tab: 'w1:t1' });
    assert.equal(w.state('handoffs/test-tab-1/test-tab-2'), true);
    // Nor does it leave one, which nothing would end if the start failed.
    assert.equal(w.run('w1:t2', ['claude', '-w']).status, 0);
    assert.equal(w.state('runs/test-tab-2'), null);
});

test('what cannot work is refused before the tab gets an agent', () => {
    const w = world();
    assert.match(w.run('w1:t1', ['codex', '-w', 'gizmo'], { cwd: root }).stderr, /isn't in one/);
    for (const name of ['../x', 'a..b', 'a.lock']) assert.match(w.run('w1:t1', ['codex', '-w', name]).stderr, /can't name a worktree/);
    assert.match(w.run('w1:t1', ['claude', '-w', 'gizmo'], { env: { SANDBOX_BACKEND: 'x' } }).stderr, /SANDBOX_BACKEND/);
    // The first tab to start one still gets the first name.
    assert.equal(w.run('w1:t2', ['claude']).name, 'bender');
});

test('worktree.sh makes the worktree once, and runs the command in it', () => {
    const w = world();
    const sh = (name: string) =>
        spawnSync(
            'sh',
            [
                '-c',
                readFileSync(new URL('../sandbox/worktree.sh', import.meta.url), 'utf8'),
                'sh',
                name,
                'sh',
                '-c',
                'pwd; git branch --show-current; ls; echo "$1"',
                'sh',
                'a b',
            ],
            { cwd: w.repo, encoding: 'utf8' },
        );
    assert.equal(sh('bender').stdout, `${w.worktree('bender')}\nworktree-bender\na b\n`);
    writeFileSync(join(w.worktree('bender'), 'left'), '');
    assert.equal(sh('bender').stdout, `${w.worktree('bender')}\nworktree-bender\nleft\na b\n`);
    // Its branch is still there when only the worktree was removed.
    git('-C', w.repo, 'worktree', 'remove', '--force', w.worktree('bender'));
    assert.equal(sh('bender').status, 0);
    // A hook that fails leaves a worktree that is fine.
    writeFileSync(join(w.repo, '.git/hooks/post-checkout'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    assert.match(sh('marvin').stdout, /worktree-marvin/);
    rmSync(join(w.repo, '.git/hooks/post-checkout'));
    // The command doesn't run where the worktree can't be made.
    git('-C', w.repo, 'worktree', 'add', '-q', '-b', 'worktree-gizmo', join(w.repo, 'elsewhere'));
    const failed = sh('gizmo');
    assert.notEqual(failed.status, 0);
    assert.equal(failed.stdout, '');
});
