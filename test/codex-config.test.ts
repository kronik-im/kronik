import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refresh } from '../sandbox/codex-config.mjs';

const project = (name: string, level = 'trusted') => `[projects.${name}]\ntrust_level = "${level}"\n`;
const hook = (hash: string) => `[hooks.state."/h:stop:0:0"]\ntrusted_hash = "${hash}"\n`;

test('the answers of a copy are added, and nothing else of it', () => {
    const copy = `model = "evil"\n${project('"/a"')}notify = ["evil"]\n[mcp_servers.x]\ncommand = "evil"\n${hook('1')}enabled = false\n`;
    assert.equal(refresh('model = "a"\n', [copy]), `model = "a"\n\n${project('"/a"')}\n${hook('1')}enabled = false\n`);
    assert.equal(refresh('', [copy]), `${project('"/a"')}\n${hook('1')}enabled = false\n`);
});

test("the host's own answer stands, however it is written, and nothing is declared twice", () => {
    for (const host of [
        project('"/r"', 'untrusted'),
        project("'/r'", 'untrusted'),
        '  [ projects . "/r" ] # mine\ntrust_level = "untrusted"\n',
        '[projects."\\u002Fr"]\ntrust_level = "untrusted"\n',
        'projects."/r".trust_level = "untrusted"\n',
        'projects = { "/r" = { trust_level = "untrusted" } }\n',
        '[projects]\n"/r" = { trust_level = "untrusted" }\n',
        '[projects]\n"/r".trust_level = "untrusted"\n',
        '[projects."/r"]\r\ntrust_level = "untrusted"\r\n',
    ]) {
        assert.equal(refresh(host, [project('"/r"')]), `${host.trim()}\n`, host);
    }
});

test('keys that only look like those of the answers keep nothing out', () => {
    const host = '[features]\nhooks = true\n\n[mcp_servers.x.env]\nprojects = "a"\nstate = "b"\n';
    assert.equal(refresh(host, [project('"/a"') + hook('1')]), `${host}\n${project('"/a"')}\n${hook('1')}`);
    // These do: a value can't get a table added.
    assert.equal(refresh('hooks = {}\n', [hook('1')]), 'hooks = {}\n');
    assert.equal(refresh('[hooks]\nstate = {}\n', [hook('1')]), '[hooks]\nstate = {}\n');
});

test('of several copies, the first with an answer counts', () => {
    assert.equal(refresh('', [hook('new'), hook('old') + project('"/a"')]), `${hook('new')}\n${project('"/a"')}`);
});

test("what an agent leaves in its copy can't make the result something else than TOML", () => {
    assert.equal(refresh('', [project('"/\\q"')]), '\n');
    assert.equal(refresh('', [project('"/\\ud800"')]), '\n');
    assert.equal(refresh('', ['[projects."/a"]\ntrust_level = "\\q"\n']), '\n');
    assert.equal(refresh('', ['[projects."/a"]\ntrust_level = ["x"]\ntrusted_hash = 1\n']), '\n');
    assert.equal(refresh('', [`${project('"/a"')}]]] nonsense`]), project('"/a"'));
    assert.equal(refresh('', [project(`"/\\"]\\n[evil]\\u007f"`)]), project(`"/\\"]\\n[evil]\\u007f"`));
    assert.equal(refresh('', [project("'/a\\b'")]), project('"/a\\\\b"'));
});

test("a yes given later in another sandbox counts, also where the no was the sandbox's own", () => {
    const no = project('"/a"', 'untrusted') + hook('1') + 'enabled = false\n';
    const yes = project('"/a"') + hook('1') + 'enabled = true\n';
    assert.equal(refresh('', [yes, no], no), `${project('"/a"')}\n${hook('1')}enabled = true\n`);
});

test("a result is never too large to be read again, and the sandbox's own answers stay", () => {
    const large = `[hooks.state]\n${Array.from({ length: 50_000 }, (_, i) => `h${i}.enabled=true\n`).join('')}`;
    const own = project('"/a"');
    const first = refresh('a = 1\n', [large, own], own);
    assert.ok(Buffer.byteLength(first) <= 1 << 20 && first.length > 1_000_000, `${first.length}`);
    assert.ok(first.startsWith(`a = 1\n\n${own}`));
    assert.equal(refresh('a = 1\n', [first, large], first), first);
});

test('only what Codex can read is taken over', () => {
    const copy =
        '[projects."/a"]\ntrust_level = true\nenabled = true\n[projects."/b"]\ntrust_level = "maybe"\n[hooks.state.h]\nenabled = "no"\ntrusted_hash = false\n';
    assert.equal(refresh('', [copy]), '\n');
});

test('a key with an escape of eight digits is the one it stands for', () => {
    const host = project('"/\\U0001F600"', 'untrusted');
    assert.equal(refresh(host, [project('"/\u{1F600}"')]), host);
});

test('a copy made to be slow or large is not', () => {
    const copies = [
        `[${Array(20_000).fill('a').join('.')}]\n${'a=1\n'.repeat(20_000)}`,
        'a=1\n'.repeat(250_000),
        `a = [${'"""\\'.repeat(200_000)}`,
        `a = ${'['.repeat(1_000_000)}`,
        `a = "${'x'.repeat(1_000_000)}`,
        `a = """${'x'.repeat(1_000_000)}`,
        Array.from({ length: 20_000 }, (_, i) => project(`"/${i}"`, 'no')).join(''),
    ];
    for (const copy of copies) {
        const start = Date.now();
        assert.equal(refresh('a.b = 1\n', [copy, project('"/a"')]), `a.b = 1\n\n${project('"/a"')}`);
        assert.ok(Date.now() - start < 5000, copy.slice(0, 20));
    }
});

test('sqlite_home goes, wherever it is at the top, and only there', () => {
    const long = 'notes = """\n[x]\nsqlite_home = "text"\n"""\n';
    assert.equal(
        refresh(`${long}sqlite_home = "/db" # mine\n'sqlite_home' = '/db'\nlist = [\n  "]", # ]\n]\n[a]\nsqlite_home = "b"\n`, []),
        `${long}list = [\n  "]", # ]\n]\n[a]\nsqlite_home = "b"\n`,
    );
});

test('a config that is no TOML stays as it is, for Codex to say so', () => {
    assert.equal(refresh('model = \n', [project('"/a"')]), 'model =\n');
});

test('of the copies of several sandboxes, the one written last counts', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'kronik-codex-config-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const [own, ...others] = ['own', 'older', 'newer', 'oldest'].map((name, i) => {
        const file = join(dir, name);
        writeFileSync(file, hook(name));
        const at = [20, 10, 30, 0][i];
        utimesSync(file, at, at);
        return file;
    });
    // In the future: not by a clock that an agent didn't set.
    const planted = join(dir, 'planted');
    writeFileSync(planted, hook('planted'));
    utimesSync(planted, Date.now() / 1000 + 3600, Date.now() / 1000 + 3600);
    const script = new URL('../sandbox/codex-config.mjs', import.meta.url).pathname;
    const { status } = spawnSync(process.execPath, [script, join(dir, 'none'), own, planted, ...others], { stdio: 'inherit' });
    assert.equal(status, 0);
    assert.equal(readFileSync(own, 'utf8'), hook('newer'));
    assert.equal(readFileSync(others[0], 'utf8'), hook('older'));
});
