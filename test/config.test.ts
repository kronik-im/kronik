import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stateDir = mkdtempSync(join(tmpdir(), 'kronik-'));
process.env.KRONIK_STATE_DIR = stateDir;
after(() => rmSync(stateDir, { recursive: true, force: true }));

const { sandboxSettings, checkWorkspaces, sharedDirName, KRONIK_BIN } = await import('../dist/config.js');
const { resolveWorkspace, workspaceConfig, notSetUp } = await import('../dist/herdr/workspace.js');

const config = { workspaces: { 'Kronik test': { room: 'k@c.org' }, Webshop: {} } };
const ws = (workspace_id: string, label: string) => ({ workspace_id, label });
const live = (...ids: string[]) => new Set(ids);
const pinDir = join(stateDir, 'workspaces');
const pin = (id: string, key: string | null) => {
    mkdirSync(pinDir, { recursive: true });
    writeFileSync(join(pinDir, `${id}.json`), JSON.stringify(key));
};

test('a workspace matches by label, and is pinned to that entry', () => {
    assert.deepEqual(resolveWorkspace(config, ws('wJ', 'Kronik test'), {}, live('wJ')), {
        key: 'Kronik test',
        pins: { wJ: 'Kronik test' },
    });
});

test('a renamed workspace keeps its entry', () => {
    const pins = { wJ: 'Kronik test' };
    assert.deepEqual(resolveWorkspace(config, ws('wJ', 'Kronik'), pins, live('wJ')), { key: 'Kronik test', pins });
});

test('a workspace that is not listed, and has no pin, gets nothing', () => {
    assert.equal(resolveWorkspace(config, ws('wX', 'Other'), {}, live('wX')).key, null);
    assert.equal(resolveWorkspace(config, null, {}, live()).key, null);
});

test('while the pinned workspace exists, no other one takes its entry by label', () => {
    const pins = { wJ: 'Kronik test' };
    assert.deepEqual(resolveWorkspace(config, ws('wK', 'Kronik test'), pins, live('wJ', 'wK')), {
        key: null,
        pins,
        heldBy: 'wJ',
    });
});

test('pins to workspaces Herdr no longer lists are dropped, so a reused id inherits nothing', () => {
    // wJ was closed (Herdr lists only wA), then a new workspace gets the label.
    const r = resolveWorkspace(config, ws('wK', 'Kronik test'), { wJ: 'Kronik test', wA: 'Webshop' }, live('wK', 'wA'));
    assert.deepEqual(r, { key: 'Kronik test', pins: { wA: 'Webshop', wK: 'Kronik test' } });
    // A new, unlisted workspace that got a closed one's id gets nothing.
    assert.deepEqual(resolveWorkspace(config, ws('wJ', 'Scratch'), { wJ: 'Kronik test' }, live()), { key: null, pins: {} });
});

test('with no list from Herdr, every pin is kept', () => {
    const pins = { wJ: 'Kronik test', wA: 'Webshop' };
    assert.deepEqual(resolveWorkspace(config, ws('wJ', 'Kronik'), pins, null), { key: 'Kronik test', pins });
});

test('a pin to an entry that was removed from the config falls back to the label', () => {
    const renamed = { workspaces: { Kronik: { room: 'k@c.org' } } };
    assert.deepEqual(resolveWorkspace(renamed, ws('wJ', 'Kronik'), { wJ: 'Kronik test' }, live('wJ')), {
        key: 'Kronik',
        pins: { wJ: 'Kronik' },
    });
    assert.deepEqual(resolveWorkspace(renamed, ws('wJ', 'Other'), { wJ: 'Kronik test' }, live('wJ')), {
        key: null,
        pins: {},
    });
});

test('workspaceConfig keeps one pin file per workspace, and the entry key gives the accounts', () => {
    rmSync(pinDir, { recursive: true, force: true });
    pin('wA', 'Webshop');
    const herdrList = [ws('wJ', 'Kronik test'), ws('wA', 'Webshop')];
    assert.equal(workspaceConfig(config, ws('wJ', 'Kronik test'), { live: herdrList })?.room, 'k@c.org');
    assert.equal(JSON.parse(readFileSync(join(pinDir, 'wJ.json'), 'utf8')), 'Kronik test');
    const after = workspaceConfig(config, ws('wJ', 'Kronik'), { live: [ws('wJ', 'Kronik'), ws('wA', 'Webshop')] });
    assert.deepEqual(after, { label: 'Kronik test', room: 'k@c.org', launcher: null, sandboxedMayDirectUnsandboxed: false });
    // wA closed: its pin goes.
    workspaceConfig(config, ws('wJ', 'Kronik'), { live: [ws('wJ', 'Kronik')] });
    assert.deepEqual(readdirSync(pinDir).sort(), ['wJ.json']);
});

test('notSetUp says when another workspace holds the entry', () => {
    rmSync(pinDir, { recursive: true, force: true });
    pin('wJ', 'Kronik test');
    const both = [ws('wJ', 'Kronik'), ws('wK', 'Kronik test')];
    assert.equal(workspaceConfig(config, ws('wK', 'Kronik test'), { live: both }), null);
    assert.match(notSetUp(config, ws('wK', 'Kronik test'), { live: both }), /belongs to another Herdr workspace \(wJ\)/);
    assert.equal(notSetUp(config, ws('wX', 'Other'), { live: both }), `Kronik isn't set up for workspace "Other"`);
});

test('a pin file holding junk is ignored', () => {
    rmSync(pinDir, { recursive: true, force: true });
    pin('wJ', null);
    assert.equal(workspaceConfig(config, ws('wJ', 'Kronik test'), { live: [ws('wJ', 'Kronik test')] })?.label, 'Kronik test');
});

test('a state dir that cannot be written still resolves, unsaved', () => {
    rmSync(pinDir, { recursive: true, force: true });
    mkdirSync(pinDir);
    chmodSync(pinDir, 0o500);
    try {
        assert.equal(workspaceConfig(config, ws('wJ', 'Kronik test'), { live: [ws('wJ', 'Kronik test')] })?.label, 'Kronik test');
        assert.deepEqual(readdirSync(pinDir), []);
    } finally {
        chmodSync(pinDir, 0o700);
    }
});

test("a workspace's launcher is its own command, else Kronik's sandbox when it has one", () => {
    const cfg = {
        sandbox: { rw_dirs: ['~/notes'] },
        workspaces: { Own: { launcher: '~/bin/l.sh' }, Boxed: {}, Off: { sandbox: false } },
    };
    const list = [ws('w1', 'Own'), ws('w2', 'Boxed'), ws('w3', 'Off')];
    rmSync(pinDir, { recursive: true, force: true });
    assert.match(workspaceConfig(cfg, list[0], { live: list })!.launcher![0], /\/bin\/l\.sh$/);
    assert.deepEqual(workspaceConfig(cfg, list[1], { live: list })?.launcher, [KRONIK_BIN, 'sandbox']);
    assert.equal(workspaceConfig(cfg, list[2], { live: list })?.launcher, null);
    assert.equal(workspaceConfig({ workspaces: { Boxed: {} } }, list[1], { live: list })?.launcher, null);
    assert.equal(sandboxSettings(cfg, 'Off'), null);
    assert.deepEqual(sandboxSettings(cfg, 'Boxed')?.allow, []);
});

test('a malformed sandbox block leaves every workspace working, and only kronik sandbox says so', () => {
    const cfg = { sandbox: { rw_dir: ['~/x'] }, workspaces: { Boxed: {} } };
    const list = [ws('w2', 'Boxed')];
    rmSync(pinDir, { recursive: true, force: true });
    assert.deepEqual(workspaceConfig(cfg, list[0], { live: list })?.launcher, [KRONIK_BIN, 'sandbox']);
    assert.throws(() => sandboxSettings(cfg, 'Boxed'), /doesn't take/);
});

test('shared memory is opt-in and a workspace can override the top-level setting', () => {
    const cfg = { sandbox: { shared_memory: true }, workspaces: { Inherited: {}, Off: { sandbox: { shared_memory: false } } } };
    assert.equal(sandboxSettings(cfg, 'Inherited')?.shared_memory, true);
    assert.equal(sandboxSettings(cfg, 'Off')?.shared_memory, false);
    assert.equal(sandboxSettings({ workspaces: { Default: { sandbox: {} } } }, 'Default')?.shared_memory, false);
    assert.throws(() => sandboxSettings({ sandbox: { shared_memory: 'true' }, workspaces: {} }, 'Default'), /shared_memory.*must be a boolean/);
});

test('two workspaces with one room, or labels that differ only in case, are refused', () => {
    const check = (workspaces: Record<string, object>) => () => checkWorkspaces({ workspaces });
    assert.throws(check({ A: { room: 'r@c.org' }, B: { room: ' R@c.org' } }), /"A" and "B" both have the room r@c\.org/);
    assert.throws(check({ Web: {}, web: {} }), /"Web" and "web" .*differ only in case/);
    check({ A: { room: 'r@c.org' }, B: { room: 's@c.org' }, C: {}, D: {} })();
});

test('labels that a path cannot take as they are get directories of their own', () => {
    assert.equal(sharedDirName('Kronik'), 'kronik');
    assert.equal(sharedDirName('web-shop'), 'web-shop');
    const labels = ['web-shop', 'Web Shop', 'web/shop', 'C++', 'C#', '日本', '中国', '..', '.x', 'x'];
    const names = labels.map(sharedDirName);
    assert.equal(new Set(names).size, labels.length, names.join(' '));
    for (const name of names) assert.match(name, /^[a-z0-9_-][a-z0-9._-]*$/);
});
