import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'kronik-claude-status-'));
after(() => {
    spawnSync('chmod', ['-R', 'u+rwx', root]);
    rmSync(root, { recursive: true, force: true });
});
process.env.KRONIK_STATE_DIR = root;
const { claudeStatus, newStatusDir: maybeDir } = await import('../dist/claude-status.js');
const newStatusDir = (account: string) => {
    const dir = maybeDir(account);
    assert.ok(dir);
    return dir;
};

const skip = process.platform !== 'linux' && 'Linux only';
const module = new URL('../dist/claude-status.js', import.meta.url).href;
const status = (value: unknown) => JSON.stringify({ pid: 2, sessionId: 'x', status: value });

test('what Claude wrote is what it is doing, and anything else means that we can not tell', { skip }, () => {
    const file = join(newStatusDir('a'), '2.json');
    assert.equal(claudeStatus('a'), null, 'no file yet');
    const cases: [text: string, want: unknown][] = [
        [status('busy'), { state: 'busy' }],
        [status('idle'), { state: 'idle' }],
        [status('shell'), { state: 'idle' }],
        [JSON.stringify({ status: 'waiting', waitingFor: 'permission prompt' }), { state: 'waiting', waitingFor: 'permission prompt' }],
        [JSON.stringify({ status: 'waiting', waitingFor: 7 }), { state: 'waiting', waitingFor: null }],
        [JSON.stringify({ status: 'waiting', waitingFor: 'a\u001b[31mb' }), { state: 'waiting', waitingFor: null }],
        [JSON.stringify({ status: 'waiting', waitingFor: 'x'.repeat(200) }), { state: 'waiting', waitingFor: null }],
        [status('napping'), null],
        [status(undefined), null],
        [status(['idle']), null],
        [status('idle').slice(0, -1), null],
        ['', null],
        ['null', null],
        ['["idle"]', null],
        [JSON.stringify({ status: 'idle', name: 'x'.repeat(70_000) }), null],
    ];
    for (const [text, want] of cases) {
        writeFileSync(file, text);
        assert.deepEqual(claudeStatus('a'), want, text.slice(0, 80));
    }
    assert.equal(claudeStatus('nobody'), null);
});

test('a Claude that the agent runs itself does not speak for it', { skip }, () => {
    const dir = newStatusDir('b');
    writeFileSync(join(dir, '10.json'), status('idle'));
    writeFileSync(join(dir, '2.json'), status('busy'));
    writeFileSync(join(dir, '1.abc.key'), 'secret');
    assert.deepEqual(claudeStatus('b'), { state: 'busy' });
});

test('what an agent plants in place of its status is not followed, and does not hang us', { skip }, () => {
    const outside = join(root, 'outside.json');
    writeFileSync(outside, status('idle'));
    const plant: Record<string, (file: string) => unknown> = {
        link: (file) => symlinkSync(outside, file),
        pipe: (file) => assert.equal(spawnSync('mkfifo', [file]).status, 0),
        directory: (file) => mkdirSync(file),
        'huge file': (file) => (writeFileSync(file, ''), truncateSync(file, 2 ** 40)),
        'file without access': (file) => (writeFileSync(file, status('idle')), chmodSync(file, 0)),
    };
    for (const [what, make] of Object.entries(plant)) {
        const file = join(newStatusDir('c'), '2.json');
        rmSync(file, { recursive: true, force: true });
        make(file);
        // Root reads it all the same.
        if (what === 'file without access' && process.getuid!() === 0) continue;
        assert.equal(claudeStatus('c'), null, what);
    }
});

const until = async (done: () => boolean, what: string) => {
    for (const end = Date.now() + 5000; !done(); await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, what);
};

/** A process that takes a status directory, writes `state` there, and lives until it's killed. */
async function launch(t: TestContext, account: string, state = 'idle') {
    const code = `
        const { newStatusDir } = await import(${JSON.stringify(module)});
        const dir = newStatusDir(${JSON.stringify(account)});
        (await import('node:fs')).writeFileSync(dir + '/2.json', ${JSON.stringify(status(state))});
        console.log(dir);
        setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    // Else a test that fails would leave it, and the file would never end.
    t.after(() => child.kill('SIGKILL'));
    const [out] = (await once(child.stdout, 'data')) as [Buffer];
    const kill = async () => {
        child.kill('SIGKILL');
        await once(child, 'exit');
    };
    return { dir: String(out).trim(), pid: child.pid!, kill };
}

test('the status of a killed agent is not that of a running one, nor of the next', { skip }, async (t) => {
    const first = await launch(t, 'd');
    assert.deepEqual(claudeStatus('d'), { state: 'idle' });
    await first.kill();
    assert.ok(existsSync(join(first.dir, '2.json')));
    assert.equal(claudeStatus('d'), null);

    // Another process may get its pid.
    const reused = join(root, `claude-status/d/${process.pid}-1`);
    mkdirSync(reused);
    writeFileSync(join(reused, '2.json'), status('idle'));
    assert.equal(claudeStatus('d'), null);

    newStatusDir('d');
    assert.equal(claudeStatus('d'), null);
    assert.ok(!existsSync(first.dir) && !existsSync(reused), 'an old one is left there');
});

test('launches as the same account do not lose each other, and a suspended one does not count', { skip }, async (t) => {
    const a = await launch(t, 'e', 'idle');
    const b = await launch(t, 'e', 'busy');
    assert.deepEqual(claudeStatus('e'), { state: 'busy' });
    process.kill(a.pid, 'SIGSTOP');
    await b.kill();
    await until(() => claudeStatus('e') === null, 'suspended, but still idle');
    const c = await launch(t, 'e', 'busy');
    assert.ok(existsSync(a.dir) && !existsSync(b.dir));
    await c.kill();
    process.kill(a.pid, 'SIGCONT');
    await until(() => claudeStatus('e')?.state === 'idle', 'not idle again');
    await a.kill();
    assert.equal(claudeStatus('e'), null);
});

test('a directory with more in it than Claude puts there is not read', { skip }, () => {
    const dir = newStatusDir('g');
    writeFileSync(join(dir, '2.json'), status('idle'));
    for (let i = 0; i < 1000; i++) writeFileSync(join(dir, `x${i}`), '');
    assert.equal(claudeStatus('g'), null);
});

test('what an agent left that can not be removed stops no launch', { skip }, () => {
    const all = join(root, 'claude-status/f');
    mkdirSync(join(all, '1-1/x/y'), { recursive: true });
    chmodSync(join(all, '1-1/x'), 0);
    const dir = newStatusDir('f');
    writeFileSync(join(dir, '2.json'), status('idle'));
    assert.deepEqual(claudeStatus('f'), { state: 'idle' });
});

test('a link in place of the directory is refused, and what it leads to stays', { skip }, () => {
    const other = join(root, 'other');
    mkdirSync(join(other, '1-1'), { recursive: true });
    symlinkSync(other, join(root, 'claude-status/h'));
    assert.throws(() => maybeDir('h'), /is a symlink/);
    assert.ok(existsSync(join(other, '1-1')));
});
