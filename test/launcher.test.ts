// bin/kronik.js, which runs what was built from src/, in a checkout of its own.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** Run kronik in a checkout with these files, { path: its age in seconds }, once `change` has been at it. */
function checkout(t: TestContext, files: Record<string, number>, change: { (root: string): void; undo?: (root: string) => void } = () => {}) {
    const root = mkdtempSync(join(tmpdir(), 'kronik-launcher-'));
    t.after(() => {
        change.undo?.(root);
        rmSync(root, { recursive: true });
    });
    mkdirSync(join(root, 'bin'));
    copyFileSync(new URL('../bin/kronik.js', import.meta.url), join(root, 'bin/kronik.js'));
    writeFileSync(join(root, 'package.json'), '{ "type": "module" }');
    for (const [path, age] of Object.entries(files)) {
        const file = join(root, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, 'console.log("ran", ...process.argv.slice(2));');
        const at = Date.now() / 1000 - age;
        utimesSync(file, at, at);
    }
    change(root);
    const r = spawnSync(process.execPath, [join(root, 'bin/kronik.js'), 'name'], { encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('without a build, it says how to make one', (t) => {
    const { status, stdout, stderr } = checkout(t, { 'src/cli.js': 10 });
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /not built yet.*npm install --include=dev && npm run build/);
});

test('a build runs, with a warning when a source file is newer', (t) => {
    const ran = { status: 0, stdout: 'ran name\n', stderr: '' };
    assert.deepEqual(checkout(t, { 'src/cli.js': 20, 'src/srt/launch.ts': 20, 'dist/cli.js': 10 }), ran);
    assert.deepEqual(checkout(t, { 'dist/cli.js': 10 }), ran, 'the npm package has no src/');
    for (const newer of ['src/cli.js', 'src/srt/launch.ts']) {
        const { stderr, ...rest } = checkout(t, { [newer]: 5, 'dist/cli.js': 10 });
        assert.deepEqual({ ...rest, stderr: '' }, ran);
        assert.match(stderr, /old build.*npm run build/);
    }
});

test('a source directory that cannot be read does not stop a build from running', (t) => {
    const closed = (root: string) => chmodSync(join(root, 'src/srt'), 0);
    closed.undo = (root: string) => chmodSync(join(root, 'src/srt'), 0o700);
    const { status, stdout } = checkout(t, { 'src/srt/launch.ts': 20, 'dist/cli.js': 10 }, closed);
    assert.deepEqual({ status, stdout }, { status: 0, stdout: 'ran name\n' });
});
