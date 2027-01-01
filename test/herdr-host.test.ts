// Herdr as a host: the tests every host must pass, with a stand-in for herdr.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostContract, type HostWorld } from './host-contract.ts';
import type { Pane, Tab } from '../dist/herdr/herdr.js';

const root = mkdtempSync(join(tmpdir(), 'kronik-herdr-host-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const state = join(root, 'state');
const worldFile = join(root, 'world.json');
Object.assign(process.env, {
    KRONIK_STATE_DIR: state,
    KRONIK_CONFIG_DIR: join(root, 'config'),
    HERDR_BIN_PATH: join(root, 'herdr'),
    KRONIK_CONVERSE_BIN: join(root, 'converse'),
});
for (const name of ['KRONIK_SOCKET', 'CONVERSE_SOCKET', 'CONVERSE_ACCOUNT', 'HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID']) delete process.env[name];

const script = (path: string, body: string) => writeFileSync(path, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
script(
    process.env.HERDR_BIN_PATH!,
    `const fs = require('fs'); const f = ${JSON.stringify(worldFile)}; const w = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (w.down) { console.error('no server'); process.exit(1); }
    const a = process.argv.slice(2); const save = () => fs.writeFileSync(f, JSON.stringify(w));
    const option = (name) => a[a.indexOf(name) + 1];
    const find = (list, id) => list.find((x) => [x.pane_id ?? x.tab_id ?? x.workspace_id, x.tab_id].includes(id)) ?? process.exit(1);
    const add = (tab) => { const p = { pane_id: 'w1:p' + ++w.made, tab_id: tab, workspace_id: 'w1', agent: null, agent_status: 'unknown' }; w.panes.push(p); return p; };
    const r = {
        'workspace list': () => ({ workspaces: w.workspaces }),
        'workspace get': () => ({ workspace: find(w.workspaces, a[2]) }),
        'tab list': () => ({ tabs: w.tabs }),
        'tab get': () => ({ tab: find(w.tabs, a[2]) }),
        'tab rename': () => { find(w.tabs, a[2]).label = a[3]; save(); return {}; },
        'tab create': () => { const tab = { tab_id: 'w1:t' + ++w.made, workspace_id: 'w1', label: option('--label') }; w.tabs.push(tab); const root_pane = add(tab.tab_id); save(); return { tab, root_pane }; },
        'pane list': () => ({ panes: w.panes }),
        'pane get': () => ({ pane: find(w.panes, a[2]) }),
        'pane split': () => { const pane = add(find(w.panes, option('--pane')).tab_id); save(); return { pane }; },
        'pane run': () => { if (w.starts) find(w.panes, a[2]).agent = a[3]; save(); return {}; },
        'pane read': () => ({}),
        'pane process-info': () => ({ process_info: { shell_pid: 1, foreground_processes: [{ pid: find(w.panes, option('--pane')).agent ? 2 : 1 }] } }),
        'agent prompt': () => { w.prompts.push([a[2], a[3]]); save(); return {}; },
    }[a.slice(0, 2).join(' ')];
    if (!r) process.exit(1);
    console.log(JSON.stringify({ result: r() }));`,
);
const accounts = ['bender', 'gizmo'].map((name) => {
    const config = join(root, `${name}.json`);
    writeFileSync(config, JSON.stringify({ nick: name, mode: 'bot', policy: { rooms: ['test@muc.example.org'] } }));
    return { name, config, jid: `${name}@example.org` };
});
script(process.env.KRONIK_CONVERSE_BIN!, `for (const a of ${JSON.stringify(accounts)}) console.log(JSON.stringify(a));`);

const { herdrHost } = await import('../dist/herdr/host.js');

interface World {
    tabs: Tab[];
    panes: Pane[];
    prompts: [string, string][];
    made: number;
    starts: boolean;
    down?: boolean;
}

function herdrWorld(): HostWorld {
    rmSync(state, { recursive: true, force: true });
    mkdirSync(state);
    const workspaces = [{ workspace_id: 'w1', label: 'Test' }];
    writeFileSync(worldFile, JSON.stringify({ workspaces, tabs: [], panes: [], prompts: [], made: 0, starts: true }));
    const read = (): World => JSON.parse(readFileSync(worldFile, 'utf8'));
    const change = <T>(fn: (w: World) => T): T => {
        const w = read();
        const result = fn(w);
        writeFileSync(worldFile, JSON.stringify(w));
        return result;
    };
    const config = { workspaces: { Test: { room: 'test@muc.example.org' } } };
    mkdirSync(process.env.KRONIK_CONFIG_DIR!, { recursive: true });
    writeFileSync(join(process.env.KRONIK_CONFIG_DIR!, 'config.json'), JSON.stringify(config));
    return {
        host: herdrHost,
        config,
        accounts,
        open: ({ agent, state: agent_status = 'unknown', cwd = '/src', beside } = {}) =>
            change((w) => {
                let tab_id = w.panes.find((p) => p.pane_id === beside)?.tab_id;
                if (!tab_id) {
                    tab_id = `w1:t${++w.made}`;
                    w.tabs.push({ tab_id, workspace_id: 'w1', label: 'x' });
                }
                const pane_id = `w1:p${++w.made}`;
                w.panes.push({ pane_id, tab_id, workspace_id: 'w1', agent: agent ?? null, agent_status, cwd });
                return pane_id;
            }),
        exit: (key) => change((w) => void (w.panes.find((p) => p.pane_id === key)!.agent = null)),
        close: (key) => change((w) => void (w.panes = w.panes.filter((p) => p.pane_id !== key))),
        reachable: (yes) => change((w) => void (w.down = !yes)),
        enter(key) {
            delete process.env.HERDR_ENV;
            delete process.env.HERDR_PANE_ID;
            if (key !== null) Object.assign(process.env, { HERDR_ENV: '1', HERDR_PANE_ID: key });
        },
        prompts: (key) =>
            read()
                .prompts.filter(([id]) => id === key)
                .map(([, text]) => text),
        starts: (yes) => change((w) => void (w.starts = yes)),
    };
}

hostContract('Herdr', herdrWorld);
