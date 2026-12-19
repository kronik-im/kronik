import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'kronik-state-'));
process.env.KRONIK_STATE_DIR = state;
after(() => rmSync(state, { recursive: true, force: true }));

const { writeState, recordFile, readRecords, removeRecord, removeRecordIfSame, readState } = await import('../src/config.js');
const { delegatesOf } = await import('../src/runs.js');
const { forgetTab, forgetPane } = await import('../src/agents.js');

test('records keep their keys, whatever characters those have', () => {
    const keys = ['w1:p2', 'ws-tab-1-tab-3@conference.example.org', 'a/../b', '100%'];
    for (const key of keys) writeState(recordFile('odd', key), { key });
    assert.deepEqual(readRecords('odd').sort(), keys.map((key) => [key, { key }]).sort());
    for (const key of keys) removeRecord('odd', key);
    assert.deepEqual(readRecords('odd'), []);
    assert.deepEqual(readRecords('never-written'), []);
});

test('a record replaced since it was read is not removed', () => {
    const file = recordFile('replaced', 'a');
    writeState(file, { at: 2 });
    assert.equal(removeRecordIfSame('replaced', 'a', { at: 1 }), false);
    assert.deepEqual(readState(file, null), { at: 2 });
    assert.equal(removeRecordIfSame('replaced', 'a', { at: 2 }), true);
    assert.equal(readState(file, null), null);
});

test('processes that note handoffs at once lose none', async () => {
    const runs = new URL('../src/runs.js', import.meta.url).href;
    const writer = (p) =>
        new Promise((resolve, reject) => {
            const code = `const { recordDelegate } = await import(${JSON.stringify(runs)});
                for (let i = 0; i < 50; i++) recordDelegate('a-tab-1', 'tab-${p}-' + i);`;
            const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' });
            child.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`exit ${c}`))));
        });
    await Promise.all([1, 2, 3, 4].map(writer));
    assert.equal(delegatesOf('a-tab-1').size, 200);
});

test('a closed pane or tab forgets only its own panes', () => {
    writeState(recordFile('panes', 'w1:p1'), { account: 'a-tab-1', tab: 't1' });
    writeState(recordFile('panes', 'w1:p2'), { account: 'a-tab-2', tab: 't2' });
    writeState(recordFile('panes', 'w1:p3'), { account: 'a-tab-3', tab: 't3' });
    assert.deepEqual(forgetTab('t1'), [{ account: 'a-tab-1', tab: 't1' }]);
    assert.deepEqual(forgetPane('w1:p2'), [{ account: 'a-tab-2', tab: 't2' }]);
    assert.deepEqual(forgetPane('w1:p2'), []);
    assert.deepEqual(readRecords('panes').map(([id]) => id), ['w1:p3']);
});
