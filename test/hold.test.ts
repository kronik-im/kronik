import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Occupants } from '../dist/hold.js';

const root = mkdtempSync(join(tmpdir(), 'kronik-hold-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
process.env.KRONIK_STATE_DIR = root;

const { createHold } = await import('../dist/hold.js');

const ROOM = 'agents@muc.example.org';
const OTHER = 'agents-a-b@muc.example.org';
const msg = (id: string, nick = 'bender', conversation = ROOM) => ({ id, nick, conversation, from: `${conversation}/${nick}` });
const people = (...nicks: string[]): Occupants => new Map(nicks.map((nick) => [nick, { nick, affiliation: 'member' }]));
const notJoined = () => Promise.reject(new Error("We aren't in it"));
const until = async (done: () => unknown) => {
    for (const end = Date.now() + 5_000; !done(); await new Promise((r) => setTimeout(r, 2))) assert.ok(Date.now() < end, 'timed out');
};

// A hold whose rooms answer with rooms[jid](), and what became of its messages.
function setUp(rooms: Record<string, () => Occupants | Promise<Occupants>>, opts: Partial<Parameters<typeof createHold>[0]> = {}) {
    const t = { judged: [] as string[], dropped: [] as string[], logs: [] as string[], lookups: [] as string[], active: true };
    const hold = createHold({
        lookup: async (account, room) => {
            t.lookups.push(room);
            return rooms[room]();
        },
        judge: (account, m, occupants) => t.judged.push(`${m.id} ${occupants.has(m.nick!) ? 'here' : 'gone'}`),
        drop: (account, m) => t.dropped.push(m.id),
        active: () => t.active,
        log: (l) => t.logs.push(l),
        retryMs: 5,
        ...opts,
    });
    return Object.assign(t, { hold });
}

test('messages wait for the join, in order, with one lookup for all', async () => {
    let joined = false;
    const t = setUp({ [ROOM]: () => (joined ? people('bender', 'me') : notJoined()) }, { retryMs: 50 });
    for (const id of ['1', '2', '3']) void t.hold.add('join', msg(id));
    await until(() => t.logs.length);
    void t.hold.add('join', msg('4', 'gone'));
    assert.equal(t.lookups.length, 1, 'a message meanwhile asks nothing');
    assert.deepEqual(t.judged, []);
    joined = true;
    await until(() => t.judged.length === 4);
    assert.deepEqual(t.judged, ['1 here', '2 here', '3 here', '4 gone']);
    assert.equal(t.lookups.length, 2);
    assert.ok(!t.hold.has('join', '1'));
});

test('a sender who came in during a lookup is looked up again', async () => {
    let answer: (who: Occupants) => void = () => {};
    const answers = [new Promise<Occupants>((r) => (answer = r)), people('me', 'fry')];
    const t = setUp({ [ROOM]: () => answers.shift()! });
    void t.hold.add('late', msg('1', 'gone'));
    const done = t.hold.add('late', msg('2', 'fry'));
    answer(people('me'));
    await done;
    await until(() => t.judged.length === 2);
    assert.deepEqual(t.judged, ['1 gone', '2 here']);
});

test('a room that is never joined holds up no other, and gives up with a log', async () => {
    const t = setUp({ [ROOM]: notJoined, [OTHER]: () => people('bender') }, { maxTries: 3 });
    void t.hold.add('never', msg('1'));
    void t.hold.add('never', msg('2', 'bender', OTHER));
    await until(() => t.dropped.length);
    assert.deepEqual(t.judged, ['2 here']);
    assert.deepEqual(t.dropped, ['1']);
    assert.equal(t.lookups.filter((r) => r === ROOM).length, 3);
    assert.match(t.logs.at(-1)!, /dropped 1 from bender in agents@muc.*not verified: We aren't in it/);
    assert.equal(t.logs.length, 2, 'not a line per try');
});

test('a message that could not be dropped is dropped at the next try', async () => {
    let failures = 1;
    const dropped: string[] = [];
    const t = setUp(
        { [ROOM]: notJoined },
        {
            maxTries: 1,
            drop: (account, m) => {
                if (failures-- > 0) throw new Error('disk full');
                dropped.push(m.id);
            },
        },
    );
    await t.hold.add('full', msg('1'));
    assert.match(t.logs.at(-1)!, /failed to drop 1: disk full/);
    await until(() => dropped.length);
    assert.ok(!t.hold.has('full', '1'));
});

test('messages are held and dropped when their file cannot be written', async (c) => {
    c.after(() => (process.env.KRONIK_STATE_DIR = root));
    const file = join(root, 'a-file');
    writeFileSync(file, '');
    process.env.KRONIK_STATE_DIR = join(file, 'state');
    const t = setUp({ [ROOM]: notJoined, [OTHER]: () => people('bender') }, { maxTries: 1 });
    const ids = ['1a', '1b', '1c'];
    await Promise.all(ids.map((id) => t.hold.add('unsaved', msg(id, 'bender', OTHER))));
    assert.deepEqual(
        t.judged,
        ids.map((id) => `${id} here`),
        'none waits for a next try',
    );
    assert.equal(t.lookups.length, 1);
    await t.hold.add('unsaved', msg('2'));
    await until(() => !t.hold.has('unsaved', '2'));
    assert.deepEqual(t.dropped, ['2']);
    assert.ok(t.logs.some((l) => l.startsWith('unsaved: dropped 2 ')));
    assert.ok(t.logs.some((l) => /failed to save that 2 is held/.test(l)));
});

test('an empty list is no join, and a failed judgement is tried again', async () => {
    const answers = [new Map(), people('bender'), people('bender')];
    let failures = 1;
    const judged: string[] = [];
    const t = setUp(
        { [ROOM]: () => answers.shift()! },
        {
            judge: (account, m) => {
                if (failures-- > 0) throw new Error('no history');
                judged.push(m.id);
            },
        },
    );
    void t.hold.add('empty', msg('1'));
    void t.hold.add('empty', msg('2'));
    await until(() => judged.length === 2);
    assert.deepEqual(judged, ['1', '2']);
    assert.equal(t.lookups.length, 3);
});

test('another relay goes on with what is held, and one with no agent asks nothing', async () => {
    const first = setUp({ [ROOM]: notJoined });
    void first.hold.add('again', msg('1'));
    void first.hold.add('again', msg('2'));
    await until(() => first.logs.length);
    first.active = false;
    const second = setUp({ [ROOM]: () => people('bender') });
    second.active = false;
    await second.hold.resume('again');
    assert.deepEqual(second.lookups, []);
    second.active = true;
    assert.ok(second.hold.has('again', '1'));
    await second.hold.resume('again');
    assert.deepEqual(second.judged, ['1 here', '2 here']);
    const third = setUp({});
    await third.hold.resume('again');
    assert.deepEqual(third.judged, [], 'each only once');
});

test("a sender whose name may have been another's when the occupants were listed is looked up again", async () => {
    const seen: boolean[] = [];
    const t = setUp({ [ROOM]: () => people('bender') }, { judge: (_a, _m, _o, fresh) => (seen.push(fresh), fresh ? undefined : 'stale') });
    await t.hold.add('stale', msg('1'));
    await t.hold.add('stale', msg('2'));
    assert.deepEqual(seen, [true, false, true], 'the second first by the list from before it');
    assert.equal(t.lookups.length, 2);
    assert.ok(!t.hold.has('stale', '2'));
});

test('what the daemon said before it went away is asked again', async () => {
    let list = people('bender');
    const t = setUp({ [ROOM]: () => list });
    await t.hold.add('forget', msg('1'));
    await t.hold.add('forget', msg('2'));
    assert.equal(t.lookups.length, 1);
    t.hold.forget('forget');
    list = people('me');
    await t.hold.add('forget', msg('3'));
    assert.deepEqual(t.judged, ['1 here', '2 here', '3 gone']);
});
