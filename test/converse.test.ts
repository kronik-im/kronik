import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { accountConfig, visibleAccounts, setPresence } = await import('../dist/converse.js');

// A scratch dir for one test, removed after it.
const withDir = (fn: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'kronik-converse-'));
    try {
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
};

// A stand-in converse: a shell script with this body.
const fakeConverse = (dir: string, body: string) => {
    const bin = join(dir, 'converse');
    writeFileSync(bin, `#!/bin/sh\n${body}\n`);
    chmodSync(bin, 0o755);
    return bin;
};

const withEnv = (env: NodeJS.ProcessEnv, fn: () => void) => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
        return fn();
    } finally {
        for (const k of Object.keys(env)) {
            if (k in saved) process.env[k] = saved[k];
            else delete process.env[k];
        }
    }
};

// An agent given only its daemon's socket, as a launcher that hides the
// converse configs starts it: `converse accounts` lists nothing.
const SOCKET_ONLY = {
    CONVERSE_SOCKET: '/run/user/1/converse/ws-tab-3.restricted/sock',
    CONVERSE_ACCOUNT: 'ws-tab-3',
    CONVERSE_ROOM: 'ws@conference.example.org',
    CONVERSE_OWNER: 'me@example.org',
};

test('with only a socket, its own account comes from the environment', () => {
    withEnv(SOCKET_ONLY, () => {
        assert.deepEqual(accountConfig('ws-tab-3', []), {
            name: 'ws-tab-3',
            jid: null,
            owner: 'me@example.org',
            room: 'ws@conference.example.org',
            fromEnv: true,
        });
    });
});

test('with only a socket, other accounts stay unknown', () => {
    withEnv(SOCKET_ONLY, () => assert.equal(accountConfig('ws-tab-4', []), null));
});

test('with only a socket but readable configs, a missing account stays unknown', () => {
    const other = [{ name: 'ws-tab-4', config: '/nonexistent', jid: 'ws-tab-4@example.org' }];
    withEnv(SOCKET_ONLY, () => assert.equal(accountConfig('ws-tab-3', other), null));
});

test('without a socket, CONVERSE_ACCOUNT alone gives no account', () => {
    withEnv({ ...SOCKET_ONLY, CONVERSE_SOCKET: '' }, () => assert.equal(accountConfig('ws-tab-3', []), null));
});

// File permissions don't stop root, so this can't be tested as root.
const asRoot = process.getuid?.() === 0;

test('with only a socket, an unreadable config gives its own account from the environment', { skip: asRoot }, () =>
    withDir((dir) => {
        const config = join(dir, 'ws-tab-3.json');
        writeFileSync(config, '{}');
        chmodSync(config, 0o000);
        const listed = [{ name: 'ws-tab-3', config, jid: 'ws-tab-3@example.org' }];
        withEnv(SOCKET_ONLY, () => assert.equal(accountConfig('ws-tab-3', listed)?.room, 'ws@conference.example.org'));
        withEnv({ ...SOCKET_ONLY, CONVERSE_SOCKET: '' }, () => assert.throws(() => accountConfig('ws-tab-3', listed)));
    }));

test('with only a socket, a broken or missing config is still an error', () =>
    withDir((dir) => {
        const broken = join(dir, 'ws-tab-3.json');
        writeFileSync(broken, '{');
        for (const config of [broken, join(dir, 'missing.json')]) {
            const listed = [{ name: 'ws-tab-3', config, jid: 'ws-tab-3@example.org' }];
            withEnv(SOCKET_ONLY, () => assert.throws(() => accountConfig('ws-tab-3', listed)));
        }
    }));

test('accounts that cannot be read are none with only a socket; other failures are errors', () =>
    withDir((dir) => {
        const denied = fakeConverse(dir, "echo 'converse: EACCES: permission denied, scandir' >&2; exit 1");
        withEnv({ ...SOCKET_ONLY, KRONIK_CONVERSE_BIN: denied }, () => assert.deepEqual(visibleAccounts(), []));
        withEnv({ ...SOCKET_ONLY, CONVERSE_SOCKET: '', KRONIK_CONVERSE_BIN: denied }, () =>
            assert.throws(() => visibleAccounts()),
        );
        withEnv({ ...SOCKET_ONLY, KRONIK_CONVERSE_BIN: 'false' }, () => assert.throws(() => visibleAccounts()));
        const notExecutable = join(dir, 'not-executable');
        writeFileSync(notExecutable, '');
        withEnv({ ...SOCKET_ONLY, KRONIK_CONVERSE_BIN: notExecutable }, () => assert.throws(() => visibleAccounts()));
    }));

test('presence without text leaves the message to the daemon, and empty text clears it', () =>
    withDir((dir) => {
        const bin = fakeConverse(dir, `for a in "$@"; do printf '[%s]' "$a"; done > "${join(dir, 'args')}"`);
        const args = () => readFileSync(join(dir, 'args'), 'utf8');
        withEnv({ KRONIK_CONVERSE_BIN: bin }, () => {
            setPresence('ws-tab-3', 'dnd');
            assert.equal(args(), '[presence][set][dnd][--account][ws-tab-3]');
            setPresence('ws-tab-3', 'chat', '');
            assert.equal(args(), '[presence][set][chat][][--account][ws-tab-3]');
        });
    }));

test('the workspace room is the first one listed that is not a pattern', () => {
    withDir((dir) => {
        const config = join(dir, 'account.json');
        const room = (rooms: string[]) => {
            writeFileSync(config, JSON.stringify({ policy: { rooms } }));
            return accountConfig('ws-tab-1', [{ name: 'ws-tab-1', config }])?.room;
        };
        assert.equal(room(['ws-*@c.org', 'ws@c.org']), 'ws@c.org');
        assert.equal(room(['ws@c.org', 'ws-*@c.org']), 'ws@c.org');
        assert.equal(room(['ws-*@c.org']), null);
    });
});
