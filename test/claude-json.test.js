import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refresh } from '../sandbox/claude-json.mjs';

test("the sandbox's .claude.json takes the host's values, MCP servers and login, and keeps its own state", () => {
    const host = {
        theme: 'dark',
        mcpServers: { a: {} },
        projects: { '/p': { hasTrustDialogAccepted: false, lastCost: 1, mcpServers: { b: {} } }, '/new': { lastCost: 2 } },
    };
    const copy = {
        theme: 'light',
        seen: 3,
        mcpServers: { old: {} },
        oauthAccount: { gone: true },
        projects: {
            '/p': { hasTrustDialogAccepted: true, mcpServers: { old: {} }, enabledMcpjsonServers: ['old'] },
            '/own': { hasTrustDialogAccepted: true, mcpServers: { old: {} } },
        },
    };
    assert.deepEqual(refresh(host, copy), {
        theme: 'dark',
        seen: 3,
        mcpServers: { a: {} },
        projects: {
            '/p': { hasTrustDialogAccepted: true, lastCost: 1, mcpServers: { b: {} } },
            '/new': { lastCost: 2 },
            '/own': { hasTrustDialogAccepted: true },
        },
    });
});

test('the dirs the launcher gives Claude are trusted in the copy', () => {
    const host = { projects: { '/a': { hasTrustDialogAccepted: false, lastCost: 1 } } };
    assert.deepEqual(refresh(host, {}, ['/a', '/b']).projects, {
        '/a': { hasTrustDialogAccepted: true, lastCost: 1 },
        '/b': { hasTrustDialogAccepted: true },
    });
    assert.equal(host.projects['/a'].hasTrustDialogAccepted, false);
});

test('a copy that is not what Claude writes does no harm', () => {
    for (const copy of [null, [], 'x', { projects: [] }, { projects: { '/p': null } }, JSON.parse('{"__proto__":{"x":1},"projects":{"__proto__":{"y":1}}}')]) {
        const out = refresh({ mcpServers: { a: {} } }, copy);
        assert.deepEqual(out.mcpServers, { a: {} });
        assert.equal({}.x, undefined);
        assert.equal({}.y, undefined);
    }
});
