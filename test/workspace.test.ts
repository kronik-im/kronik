// Which workspace `kronik check` finds outside Herdr, run as a command, with a
// stand-in herdr that fails the test when it is called at all.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'kronik-workspace-')));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const kronik = new URL('../bin/kronik.js', import.meta.url).pathname;
const home = join(root, 'home');
const herdrCalls = join(root, 'herdr-calls');
const herdr = join(root, 'herdr');
writeFileSync(herdr, `#!/bin/sh\necho "$*" >> "${herdrCalls}"\nexit 1\n`, { mode: 0o755 });
afterEach(() => assert.equal(existsSync(herdrCalls) && readFileSync(herdrCalls, 'utf8'), false, 'herdr was called'));

const dir = (...path: string[]) => {
    const d = join(home, ...path);
    mkdirSync(d, { recursive: true });
    return d;
};
const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=x', '-c', 'user.email=x@example.org', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
};
const repo = (...path: string[]) => {
    const d = dir(...path);
    git(d, 'init', '-q');
    git(d, 'commit', '-q', '--allow-empty', '-m', 'x');
    return d;
};

/** The config's workspaces, each with its "dirs", and a room of its own. */
function configure(dirs: Record<string, unknown>): void {
    const workspaces = Object.fromEntries(Object.entries(dirs).map(([name, d]) => [name, { room: `${name.toLowerCase()}@conference.example.org`, dirs: d }]));
    writeFileSync(join(dir('.config/kronik'), 'config.json'), JSON.stringify({ workspaces }));
}

function check(cwd: string, args: string[] = [], env = {}) {
    const r = spawnSync(process.execPath, [kronik, 'check', ...args], {
        encoding: 'utf8',
        cwd,
        env: { PATH: process.env.PATH, HOME: home, HERDR_BIN_PATH: herdr, KRONIK_STATE_DIR: join(root, 'state'), ...env },
    });
    return { status: r.status, stderr: r.stderr };
}
const PASSES = { status: 0, stderr: '' };

test('a listed checkout stands for its subdirectories and its linked worktrees, wherever they are', () => {
    const shop = repo('src/shop');
    git(shop, 'worktree', 'add', '-q', join(root, 'elsewhere'));
    git(shop, 'worktree', 'add', '-q', join(shop, '.claude/worktrees/bender'));
    configure({ Webshop: ['~/src/shop'] });
    for (const cwd of [shop, dir('src/shop/lib/deep'), join(root, 'elsewhere'), join(shop, '.claude/worktrees/bender')])
        assert.deepEqual(check(cwd), PASSES, cwd);
});

test('outside a repo the directory itself is matched, and one no workspace lists says how to add it', () => {
    configure({ Webshop: ['~/notes', '/gone'] });
    assert.deepEqual(check(dir('notes/today')), PASSES);
    const { status, stderr } = check(dir('notes-old'));
    assert.equal(status, 1);
    // Setup would add no directory that isn't a repo.
    assert.match(stderr, /no workspace lists .*\/notes-old\. If it is one's, add it to the workspace's "dirs" in .*config\.json/);
    assert.match(check(repo('unlisted')).stderr, /\/unlisted\. Run "kronik setup <workspace>" there, .* or add it to/);
});

test('a listed directory may be behind a link', () => {
    symlinkSync(dir('real'), join(home, 'link'));
    configure({ Webshop: ['~/link/'] });
    assert.deepEqual(check(dir('real/sub')), PASSES);
});

test('the most specific directory wins, in either order', () => {
    const inner = repo('code/inner');
    const outer = repo('code/outer');
    // Only the workspace that is found is asked for its room.
    const file = join(dir('.config/kronik'), 'config.json');
    const [all, one] = [{ dirs: ['~/code'] }, { dirs: ['~/code/inner'], room: 'one@conference.example.org' }];
    for (const workspaces of [
        { All: all, One: one },
        { One: one, All: all },
    ]) {
        writeFileSync(file, JSON.stringify({ workspaces }));
        assert.deepEqual(check(inner), PASSES);
        assert.match(check(outer).stderr, /"All" has no "room"/);
    }
});

test('a worktree goes by its repo, not by the workspace that lists where the worktree is', () => {
    const own = repo('own');
    git(own, 'worktree', 'add', '-q', join(dir('trees'), 'own'));
    const file = join(dir('.config/kronik'), 'config.json');
    writeFileSync(file, JSON.stringify({ workspaces: { Trees: { dirs: ['~/trees'] }, Own: { dirs: ['~/own'], room: 'own@conference.example.org' } } }));
    assert.deepEqual(check(join(home, 'trees/own')), PASSES);
});

test('two workspaces that list the same directory are an error that names both, however each writes it', () => {
    configure({ One: ['~/both'], Two: [`${dir('both')}/`] });
    const { status, stderr } = check(join(home, 'both'));
    assert.equal(status, 1);
    assert.match(stderr, /the workspaces "One" and "Two" both list .*\/both in "dirs"/);
    // Which stops no other workspace.
    configure({ One: ['~/both'], Two: ['~/both'], Three: ['~/notes'] });
    assert.deepEqual(check(dir('notes')), PASSES);
    configure({ One: ['~/both', '~/both'] });
    assert.deepEqual(check(join(home, 'both')), PASSES);
});

test('--workspace overrides the directory, and an unknown one is an error', () => {
    const file = join(dir('.config/kronik'), 'config.json');
    writeFileSync(file, JSON.stringify({ workspaces: { Roomless: { dirs: ['~/here'] }, Named: { room: 'named@conference.example.org' } } }));
    const here = dir('here');
    assert.equal(check(here).status, 1);
    assert.deepEqual(check(here, ['--workspace', 'Named']), PASSES);
    const unknown = check(here, ['--workspace', 'Nope']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /there is no workspace "Nope" in .*config\.json/);
});

test('in Herdr, the label decides: --workspace is refused, and dirs are not looked at', () => {
    configure({ Webshop: ['~/notes'] });
    const refused = check(dir('notes'), ['--workspace', 'Webshop'], { HERDR_ENV: '1' });
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /--workspace is for a terminal outside Herdr/);
    // Nor may a sandboxed agent choose: its account settles it.
    const sandboxed = check(dir('notes'), ['--workspace', 'Webshop'], { KRONIK_SOCKET: join(root, 'no.sock') });
    assert.equal(sandboxed.status, 2);
    assert.match(sandboxed.stderr, /--workspace is for a terminal outside Herdr/);
    // A pane Herdr gives no workspace for.
    const inHerdr = check(dir('notes'), [], { HERDR_ENV: '1' });
    assert.equal(inHerdr.status, 1);
    assert.match(inHerdr.stderr, /Kronik isn't set up for workspace/);
    rmSync(herdrCalls, { force: true }); // Only here may it be called.
});

test('"dirs" that are no list of directories are named', () => {
    for (const dirs of ['~/notes', ['notes'], [7]]) {
        configure({ Webshop: dirs });
        const { status, stderr } = check(dir('notes'));
        assert.equal(status, 1);
        assert.match(stderr, /no workspace lists .*\. Also, "dirs" of workspace "Webshop" in .* must be a list of directories/);
        // Another workspace is found all the same, with a warning.
        configure({ Webshop: dirs, Notes: ['~/notes'] });
        const found = check(dir('notes'));
        assert.equal(found.status, 0);
        assert.match(found.stderr, /^kronik: "dirs" of workspace "Webshop" in /);
    }
});

test('a directory inside a checkout is refused, since the checkout is what counts, but a bare repo goes by its git dir', () => {
    const mono = repo('mono');
    git(mono, 'worktree', 'add', '-q', join(home, 'mono-tree'));
    for (const inside of [dir('mono/packages/shop'), join(home, 'mono-tree')]) {
        configure({ Webshop: [inside] });
        const { status, stderr } = check(inside);
        assert.equal(status, 1);
        assert.match(stderr, /Also, "dirs" of workspace "Webshop" in .* has .*, which is part of .*\/mono; list that instead/);
    }
    const bare = dir('proj/.bare');
    git(home, 'clone', '-q', '--bare', mono, bare);
    writeFileSync(join(home, 'proj/.git'), 'gitdir: ./.bare\n');
    git(bare, 'worktree', 'add', '-q', '--detach', join(home, 'proj/main'));
    configure({ Webshop: [bare] });
    assert.deepEqual(check(join(home, 'proj/main')), PASSES);
    configure({ Webshop: ['~/mono/.git'] });
    assert.match(check(mono).stderr, /has .*\/mono\/\.git, which is part of .*\/mono; list that instead/);
});

test('a directory inside a checkout counts for the repos in it, and is no mistake beside the checkout', () => {
    repo('outer');
    const api = repo('outer/client/api');
    writeFileSync(
        join(home, '.config/kronik/config.json'),
        JSON.stringify({ workspaces: { Client: { dirs: ['~/outer/client'], room: 'c@conference.example.org' }, Outer: { dirs: ['~/outer'] } } }),
    );
    assert.deepEqual(check(api), PASSES);
    // Nor is it one of another workspace: this fails only for want of a room.
    assert.doesNotMatch(check(join(home, 'outer')).stderr, /"dirs"/);
    configure({ Outer: ['~/outer', '~/outer/client'] });
    assert.deepEqual(check(dir('outer/client')), PASSES);
});

test("a mistake among a workspace's dirs leaves its others working", () => {
    writeFileSync(
        join(home, '.config/kronik/config.json'),
        JSON.stringify({ workspaces: { Shop: { dirs: ['~/notes/shop', 'notes'], room: 's@conference.example.org' }, Other: { dirs: ['~/notes'] } } }),
    );
    const { status, stderr } = check(dir('notes/shop'));
    assert.equal(status, 0, stderr);
    assert.match(stderr, /"dirs" of workspace "Shop"/);
});
