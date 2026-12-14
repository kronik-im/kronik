import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'kronik-breakout-'));
process.env.KRONIK_STATE_DIR = join(dir, 'state');
// A stand-in converse that logs its arguments, and fails a destroy of a room
// named "stuck-..." as a daemon that is down would.
const calls = join(dir, 'calls');
const bin = join(dir, 'converse');
writeFileSync(
    bin,
    `#!/bin/sh\necho "$*" >> ${calls}\ncase "$*" in *"destroy stuck"*) echo down >&2; exit 7;; *"destroy gone"*) exit 3;; esac\n`,
);
chmodSync(bin, 0o755);
process.env.KRONIK_CONVERSE_BIN = bin;

const { breakoutRoom, openBreakout, breakoutsOf, closeBreakouts, GRACE_MS } = await import('../src/breakout.js');
const { readState, writeState } = await import('../src/config.js');
const takeCalls = () => {
    const out = readFileSync(calls, 'utf8').trim().split('\n');
    writeFileSync(calls, '');
    return out;
};

test('a breakout room is named after the workspace room and both agents', () => {
    assert.equal(breakoutRoom('Kronik@conference.example.org', 'tab-1', 'tab-3'), 'kronik-tab-1-tab-3@conference.example.org');
});

test('opening one creates it as the asker, with the other agent and the user as members, and joins the other', () => {
    const { jid, inviteError } = openBreakout({
        room: 'ws@conference.example.org',
        asker: { account: 'ws-tab-1', nick: 'tab-1' },
        agent: { account: 'ws-tab-3', nick: 'tab-3', jid: 'ws-tab-3@example.org' },
        owner: 'jc@example.org',
        about: 'PR 9',
        now: 1000,
    });
    assert.equal(jid, 'ws-tab-1-tab-3@conference.example.org');
    assert.equal(inviteError, null);
    const [create, join, invite] = takeCalls();
    assert.equal(
        invite,
        'rooms invite ws-tab-1-tab-3@conference.example.org jc@example.org --reason tab-1 and tab-3 on PR 9 --account ws-tab-1',
    );
    assert.match(create, /^rooms create ws-tab-1-tab-3@conference\.example\.org --nick tab-1 /);
    assert.match(create, /--set membersonly=true/);
    assert.match(create, /--member ws-tab-3@example\.org --member jc@example\.org --account ws-tab-1$/);
    assert.equal(join, 'rooms join ws-tab-1-tab-3@conference.example.org --nick tab-3 --account ws-tab-3');
    assert.deepEqual(breakoutsOf('ws-tab-1'), new Set([jid]));
    assert.deepEqual(breakoutsOf('ws-tab-3'), new Set([jid]));
    assert.deepEqual(breakoutsOf('ws-tab-2'), new Set());
});

test('an invite that fails leaves the room open, and says why', () => {
    writeFileSync(bin, `#!/bin/sh\necho "$*" >> ${calls}\ncase "$*" in *"rooms invite"*) echo offline >&2; exit 1;; esac\n`);
    try {
        const opened = openBreakout({
            room: 'ws@conference.example.org',
            asker: { account: 'ws-tab-2', nick: 'tab-2' },
            agent: { account: 'ws-tab-4', nick: 'tab-4', jid: 'ws-tab-4@example.org' },
            owner: 'jc@example.org',
            now: 1000,
        });
        assert.match(opened.inviteError, /offline/);
        assert.ok(breakoutsOf('ws-tab-4').has(opened.jid));
    } finally {
        writeFileSync(
            bin,
            `#!/bin/sh\necho "$*" >> ${calls}\ncase "$*" in *"destroy stuck"*) echo down >&2; exit 7;; *"destroy gone"*) exit 3;; esac\n`,
        );
        writeState('breakouts.json', { 'ws-tab-1-tab-3@conference.example.org': readState('breakouts.json', {})['ws-tab-1-tab-3@conference.example.org'] });
        writeFileSync(calls, '');
    }
});

test('a room is closed once an agent has gone, but not while the new one may be starting', () => {
    const room = 'ws-tab-1-tab-3@conference.example.org';
    closeBreakouts(new Set(['ws-tab-1']), { now: 1000 + GRACE_MS - 1 });
    assert.ok(readState('breakouts.json', {})[room]);
    closeBreakouts(new Set(['ws-tab-1', 'ws-tab-3']), { now: 1000 + GRACE_MS });
    assert.ok(readState('breakouts.json', {})[room]);
    writeFileSync(calls, '');
    closeBreakouts(new Set(['ws-tab-1']), { now: 1000 + GRACE_MS });
    assert.deepEqual(takeCalls(), [
        `rooms leave ${room} --account ws-tab-3`,
        `rooms destroy ${room} --reason Its agents are done --account ws-tab-1`,
    ]);
    assert.equal(readState('breakouts.json', {})[room], undefined);
});

test('a room that could not be destroyed is tried again, and one already gone is forgotten', () => {
    writeState('breakouts.json', {
        'stuck-a-b@c.org': { owner: 'a', members: ['b'], at: 0 },
        'gone-a-b@c.org': { owner: 'a', members: ['b'], at: 0 },
    });
    const logged = [];
    closeBreakouts(new Set(), { now: GRACE_MS, log: (m) => logged.push(m) });
    assert.deepEqual(Object.keys(readState('breakouts.json', {})), ['stuck-a-b@c.org']);
    assert.match(logged.join('\n'), /couldn't close the breakout room stuck-a-b@c\.org/);
});
