// What the SessionStart hook prints, with a stand-in `kronik` on the PATH.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'kronik-session-start-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const HOOK = fileURLToPath(new URL('../agent-hooks/session-start.mjs', import.meta.url));
const SKILL = fileURLToPath(new URL('../skills/coordination/SKILL.md', import.meta.url));

/** Claude Code passes on this many characters of a hook's output, and of more only a preview. */
const CLAUDE_LIMIT = 10_000;
/** What is left of that is for paths, labels and JIDs longer than the ones here. */
const MARGIN = 5_000;

/** Run the hook for a session that started for this reason, in a tab with this label. */
function start(source: string, { label = 'gizmo: PROJ-180', room = 'webshop@conference.example.org', on = true } = {}) {
    const home = mkdtempSync(join(root, 'home-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    mkdirSync(join(home, '.claude'));
    if (on) writeFileSync(join(home, '.claude/.coordination-always'), '');
    writeFileSync(
        join(bin, 'kronik'),
        `#!/bin/sh
echo "$1" >> "${home}/calls"
case "$1" in
tab) echo "${label}";;
name) echo gizmo;;
esac\n`,
    );
    chmodSync(join(bin, 'kronik'), 0o755);
    const r = spawnSync(process.execPath, [HOOK], {
        encoding: 'utf8',
        input: JSON.stringify({ source }),
        env: {
            PATH: `${bin}:/usr/bin:/bin`,
            HOME: home,
            HERDR_ENV: '1',
            CONVERSE_ACCOUNT: 'gizmo',
            CONVERSE_ROOM: room,
            CONVERSE_OWNER: 'me@example.org',
            CONVERSE_SOCKET: '/run/converse.sock',
        },
    });
    assert.deepEqual([r.status, r.stderr], [0, '']);
    const calls = join(home, 'calls');
    return { out: r.stdout, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
}

test("the output fits in what Claude Code passes on, whatever the session's source", () => {
    for (const source of ['startup', 'resume', 'clear', 'compact']) {
        const { out } = start(source, { label: `gizmo: ${'x'.repeat(20)}`, room: `${'r'.repeat(60)}@conference.example.org` });
        assert.ok(out.length <= CLAUDE_LIMIT - MARGIN, `${source}: ${out.length} characters`);
    }
});

test("it gives the skill's path, this tab's context and the rules that can't wait", () => {
    const { out } = start('startup');
    assert.ok(out.split('\n').includes(SKILL));
    for (const part of [
        'account gizmo',
        'webshop@conference.example.org',
        'me@example.org',
        '"gizmo: PROJ-180"',
        'Your name is gizmo',
        'kronik status',
        '--reply-to',
    ]) {
        assert.ok(out.includes(part), part);
    }
});

test('only a session that starts afresh is shown as looking for work', () => {
    for (const [source, fresh] of [
        ['startup', true],
        ['clear', true],
        ['resume', false],
        ['compact', false],
    ] as [string, boolean][]) {
        assert.equal(start(source).calls.includes('fresh'), fresh, source);
    }
});

test('it says nothing while the user has it off', () => {
    assert.deepEqual(start('startup', { on: false }), { out: '', calls: [] });
});
