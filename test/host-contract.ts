// What every host must do, whatever it is (see src/host.ts). A host's own test
// file calls hostContract() with a world that it can change: see
// herdr-host.test.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostUnreachableError, type AgentState, type Host, type Launch } from '../dist/host.js';
import type { Config } from '../dist/config.js';
import type { Account } from '../dist/converse.js';

/** The host with stand-ins or a server of its own around it, for one test. */
export interface HostWorld {
    host: Host;
    /** Has one workspace, "Test", that the seats are in. */
    config: Config;
    /** The accounts of two agents of that workspace, "bender" and "gizmo". */
    accounts: Account[];
    /** Open a seat, in a view of its own or in that of another seat. Returns its key. */
    open: (opts?: { agent?: string; state?: AgentState; cwd?: string; beside?: string }) => string;
    /** The agent in a seat exits, and leaves the seat. */
    exit: (key: string) => void;
    close: (key: string) => void;
    /** Stop the host from answering, or have it answer again. */
    reachable: (yes: boolean) => void;
    /** Have this process run in a seat, or outside the host. */
    enter: (key: string | null) => void;
    /** The prompts an agent got. */
    prompts: (key: string) => string[];
    /** Whether an agent that starts from now on stays. If not, it exits at once. */
    starts: (yes: boolean) => void;
}

export function hostContract(name: string, world: () => HostWorld): void {
    const check = (what: string, fn: (w: HostWorld) => void | Promise<void>): void =>
        void test(`${name}: ${what}`, async () => {
            const w = world();
            try {
                await fn(w);
            } finally {
                w.enter(null);
                w.reachable(true);
            }
        });

    check('each seat has a key of its own, and says what runs there', ({ host, open }) => {
        const agent = open({ agent: 'claude', state: 'working', cwd: '/src/a' });
        const shell = open({ cwd: '/src/b' });
        const { seats, complete } = host.seats();
        assert.ok(complete);
        assert.equal(new Set(seats.map((s) => s.key)).size, seats.length);
        const found = seats.find((s) => s.key === agent)!;
        assert.deepEqual([found.host, found.agent, found.state, found.cwd], [host.name, 'claude', 'working', '/src/a']);
        assert.deepEqual(host.seat(agent), found);
        assert.equal(host.seat(shell)?.agent, null);
        assert.equal(host.busy(shell), false);
        const root = host.rootPid(agent);
        assert.ok(root === null || root > 0);
    });

    check('a seat that closed is gone, and one of a host that does not answer is not known', ({ host, config, open, close, reachable }) => {
        const [kept, closed] = [open({ agent: 'claude' }), open()];
        const seat = host.seat(kept)!;
        const { area, view } = seat;
        close(closed);
        assert.equal(host.seat(closed), null);
        assert.equal(host.busy(closed), false);
        assert.equal(host.rootPid(closed), null);
        assert.equal(host.up(), true);
        reachable(false);
        assert.equal(host.up(), false);
        for (const [what, ask] of Object.entries({
            seat: () => host.seat(kept),
            'closed seat': () => host.seat(closed),
            seats: () => host.seats(),
            busy: () => host.busy(kept),
            rootPid: () => host.rootPid(kept),
            workspacesOf: () => host.workspacesOf(config, [seat]),
            workspaceOf: () => host.workspaceOf(config, seat),
            views: () => host.views(area),
            viewOf: () => host.viewOf({ view }),
        }))
            assert.throws(ask, HostUnreachableError, what);
        host.notify('A title', 'and a text'); // Which nobody sees, and that is no error.
        reachable(true);
        assert.equal(host.seat(kept)?.agent, 'claude');
    });

    check('no agent loses its account while its host does not answer', async ({ host, accounts, open, close, exit, reachable }) => {
        const { assignAccount, noteExited, pickAccount, GRACE_MS } = await import('../dist/accounts.js');
        const [a, b, c] = [open({ agent: 'claude' }), open({ agent: 'claude' }), open()];
        const ws = { label: 'Test', room: 'test@muc.example.org' };
        const given = [a, b].map((key) => assignAccount(key, { host: host.name, ws, accounts }));
        const later = Date.now() + 2 * GRACE_MS;
        reachable(false);
        assert.throws(() => pickAccount(c, { ws, accounts, now: later }), /can't tell whether the agent/);
        assert.throws(() => pickAccount(c, { ws, accounts, only: given[0], now: later }), /can't tell whether the agent/);
        reachable(true);
        assert.throws(() => pickAccount(c, { ws, accounts, now: later }), /has a running agent/);
        exit(a);
        noteExited(a);
        assert.equal(pickAccount(c, { ws, accounts, now: later }).account, given[0]);
        close(b);
        assert.equal(pickAccount(c, { ws, accounts, now: later }).account, given[1], 'one whose seat closed goes first');
    });

    check('this process knows its own seat, and that it is outside', ({ host, open, enter }) => {
        const key = open({ agent: 'claude' });
        enter(key);
        assert.equal(host.here(), true);
        assert.equal(host.ownKey(), key);
        assert.deepEqual(host.speaker(), { key, agent: true });
        assert.equal(host.ownArea(), host.seat(key)!.area);
        enter(null);
        assert.equal(host.here(), false);
        assert.throws(() => host.ownKey(), /not in a/);
    });

    check("a seat is in one of the config's workspaces, or says why not", ({ host, config, open, enter }) => {
        const [key, other] = [open(), open({ agent: 'claude' })];
        const seats = [key, other].map((k) => host.seat(k)!);
        assert.deepEqual(
            [...host.workspacesOf(config, seats)],
            [
                [key, 'Test'],
                [other, 'Test'],
            ],
        );
        const found = host.workspaceOf(config, seats[0]);
        assert.deepEqual([found.key, found.problem], ['Test', null]);
        enter(key);
        assert.deepEqual(host.ownWorkspace(config), { ...found, area: seats[0].area });
        enter(null);
        assert.equal(host.ownWorkspace(config), null);
        const gone = (e: unknown) => e instanceof Error && !(e instanceof HostUnreachableError);
        assert.throws(() => host.workspaceOf(config, { ...seats[0], key: 'none', area: 'none' }), gone, 'one whose area closed is no unreachable host');
        const none = { workspaces: {} };
        assert.equal(host.workspacesOf(none, seats).size, 0);
        const { key: entry, problem } = host.workspaceOf(none, seats[0]);
        assert.equal(entry, null);
        assert.ok(problem);
    });

    check('an agent titles its own view, and agents that share one keep their titles', async ({ host, accounts, open }) => {
        const { assignAccount } = await import('../dist/accounts.js');
        const ws = { label: 'Test', room: 'test@muc.example.org' };
        const [a, other] = [open({ agent: 'claude' }), open()];
        assignAccount(a, { host: host.name, ws, accounts });
        const title = (key: string) => host.viewOf(host.seat(key)!).title;
        const before = title(other);
        assert.equal(host.setTitle({ seat: host.seat(a)!, nick: 'bender', ws }, 'bender: PR 1'), 'bender: PR 1');
        assert.deepEqual([title(a), title(other)], ['bender: PR 1', before]);
        const { area, view } = host.seat(a)!;
        assert.deepEqual(
            host.views(area).find((v) => v.id === view),
            { id: view, title: 'bender: PR 1' },
        );

        const b = open({ agent: 'claude', beside: a });
        assert.equal(host.seat(b)!.view, view);
        assignAccount(b, { host: host.name, ws, accounts });
        assert.equal(host.setTitle({ seat: host.seat(b)!, nick: 'gizmo', ws }, 'gizmo: PR 2'), 'bender + gizmo');
        assert.deepEqual([host.givenTitle(a, 'bender'), host.givenTitle(b, 'gizmo')], ['bender: PR 1', 'gizmo: PR 2']);
        assert.equal(host.givenTitle(a, 'marvin'), null, 'not that of an agent that was there before');
    });

    check('a prompt reaches the agent it is for, whole', ({ host, open, prompts }) => {
        if (!host.terminal) return;
        const [a, b] = [open({ agent: 'claude', state: 'idle' }), open({ agent: 'claude', state: 'idle' })];
        host.terminal.prompt(a, 'one\ntwo');
        assert.deepEqual([prompts(a), prompts(b)], [['one\ntwo'], []]);
        assert.equal(typeof host.terminal.screen(a), 'string');
    });

    for (const split of [false, true]) {
        check(`an agent that is started ${split ? 'beside another' : 'in a view of its own'} runs, or the start fails`, async ({ host, open, starts }) => {
            const asker = open({ agent: 'claude' });
            const { area, view } = host.seat(asker)!;
            const place = () => host.place({ area, beside: split ? { key: asker, direction: 'right' } : null, usable: () => true });
            const first = place();
            // What a host can't do is an answer.
            if ('todo' in first) return assert.ok(first.todo);
            assert.equal(host.seats().seats.length, 1, 'finding a place changes nothing');
            assert.ok(first.would('gizmo: PR 2'));
            const calls: [string, string][] = [];
            const launch: Launch = {
                title: 'gizmo: PR 2',
                nick: 'gizmo',
                ws: { label: 'Test', room: 'test@muc.example.org' },
                cwd: process.cwd(),
                command: 'claude',
                harness: 'claude',
                expect: 'claude',
                seated: (key) => void calls.push(['seated', key]),
                launching: (seat) => void calls.push(['launching', seat.key]),
                failed: (key) => void calls.push(['failed', key]),
            };
            const { key, view: shown } = await first.start(launch);
            assert.equal(host.seat(key)?.agent, 'claude');
            assert.equal(host.seat(key)?.view, shown.id);
            assert.equal(shown.id === view, split);
            assert.deepEqual(calls.splice(0), [
                ['seated', key],
                ['launching', key],
            ]);

            starts(false);
            const second = place();
            assert.ok(!('todo' in second));
            await assert.rejects(second.start(launch), /claude exited during startup/);
            assert.deepEqual(
                calls.map(([what]) => what),
                ['seated', 'launching', 'failed'],
            );
        });
    }
}
