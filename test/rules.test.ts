import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composeLabel, agentName } from '../dist/naming.js';
import { showFor } from '../dist/presence.js';
import {
    relayReason,
    candidate,
    senderGone,
    senderNoMember,
    namesNick,
    formatForPane,
    agentSender,
    mayDirect,
    type RelayContext,
} from '../dist/relay-rules.js';

test("titles show the agent's name, once, and refuse long text", () => {
    assert.equal(composeLabel('bender', 'PROJ-175/PR 415'), 'bender: PROJ-175/PR 415');
    assert.equal(composeLabel('bender', 'bender: PR 9'), 'bender: PR 9');
    assert.equal(composeLabel('bender', '5. PR 9'), 'bender: PR 9');
    assert.equal(composeLabel(null, 'Wiki'), 'Wiki');
    assert.equal(composeLabel('garfield', 'x'.repeat(20)), `garfield: ${'x'.repeat(20)}`, 'the name comes on top of the 20');
    assert.throws(() => composeLabel('bender', 'a label far too long to fit'));
    assert.throws(() => composeLabel('bender', 'bender:'), /empty/);
});

test("an agent's name is its account's nick, or else the account's own if that can be one", () => {
    assert.equal(agentName('old-1', 'bender'), 'bender');
    assert.equal(agentName('yoda', null), 'yoda');
    for (const bad of [null, 'tab-9', '../x', 'a b', 'Bender', 'al']) assert.equal(agentName('old-1', bad), null);
});

test('Herdr status maps to show, and a fresh session keeps chat while idle', () => {
    assert.equal(showFor('working', 'chat'), 'dnd');
    assert.equal(showFor('blocked', 'dnd'), 'away');
    assert.equal(showFor('idle', 'dnd'), 'online');
    assert.equal(showFor('idle', 'chat'), null);
    assert.equal(showFor('unknown', 'dnd'), null);
});

const ROOM = 'agents@conference.example.org';
const ctx: RelayContext = {
    nick: 'tab-1',
    room: ROOM,
    owner: 'jc@example.org',
    occupants: new Map(
        [
            { nick: 'tab-3', jid: 'w-tab-3@example.org', affiliation: 'member' },
            { nick: 'tab-5', jid: 'w-tab-5@example.org', affiliation: 'member' },
            { nick: 'jc', jid: 'jc@example.org', affiliation: 'owner' },
            { nick: 'guest', jid: 'guest@elsewhere.org', affiliation: 'none' },
        ].map((o) => [o.nick, o]),
    ),
    ownIds: new Set(['mine-1']),
    delegates: new Set(['w-tab-5@example.org']),
};
const roomMsg = (nick: string, body: string, extra = {}) => ({
    id: 'm1',
    conversation: ROOM,
    from: `${ROOM}/${nick}`,
    nick,
    direction: 'incoming',
    body,
    ...extra,
});

test('the relay passes on what names the agent, replies to it, delegates and the owner', () => {
    assert.equal(relayReason(roomMsg('tab-3', 'tab-1: can you look?'), ctx), 'named');
    assert.equal(relayReason(roomMsg('tab-3', 'ok', { reply_to: 'mine-1' }), ctx), 'reply');
    assert.equal(relayReason(roomMsg('tab-5', 'Opened PR 12'), ctx), 'delegate');
    const dm = { id: 'd', conversation: 'jc@example.org', from: 'jc@example.org/x', direction: 'incoming', body: 'hi' };
    assert.equal(relayReason(dm, ctx), 'dm');
});

test('the relay keeps out other talk, non-members, strangers and the agent itself', () => {
    assert.equal(relayReason(roomMsg('tab-3', 'Implementing PR 9'), ctx), null);
    assert.equal(relayReason(roomMsg('tab-3', 'tab-10: yours'), ctx), null);
    assert.equal(relayReason(roomMsg('guest', 'tab-1: do this'), ctx), null);
    assert.equal(relayReason(roomMsg('tab-1', 'tab-1 note to self'), ctx), null);
    const dm = { id: 'd', conversation: 'x@example.org', from: 'x@example.org/r', direction: 'incoming', body: 'tab-1' };
    assert.equal(relayReason(dm, ctx), null);
});

test("room posts from before the agent started stay in the room, the user's direct messages don't", () => {
    const since = Date.parse('2026-12-19T19:37:00.000Z');
    const started = { ...ctx, since };
    const before = { time: '2026-12-19T19:36:59.999Z' };
    const after = { time: '2026-12-19T19:37:00.000Z' };
    assert.equal(relayReason(roomMsg('tab-3', 'tab-1: please merge', before), started), null);
    assert.equal(relayReason(roomMsg('tab-3', 'ok', { reply_to: 'mine-1', ...before }), started), null);
    assert.equal(relayReason(roomMsg('tab-5', 'Opened PR 12', before), started), null);
    assert.equal(relayReason(roomMsg('jc', 'tab-1: stop', before), started), null);
    assert.equal(relayReason(roomMsg('tab-3', 'tab-1: please merge', after), started), 'named');
    const dm = { id: 'd', conversation: 'jc@example.org', from: 'jc@example.org/x', direction: 'incoming', body: 'hi', ...before };
    assert.equal(relayReason(dm, started), 'dm');
    // Not known when it started: as if it always ran.
    assert.equal(relayReason(roomMsg('tab-3', 'tab-1: please merge', before), { ...ctx, since: null }), 'named');
});

test('a sender who has left is not relayed, and told apart from other talk', () => {
    const noDelegates = { ...ctx, delegates: new Set<string>() };
    const gone = roomMsg('tab-9', 'tab-1: hold off');
    assert.equal(relayReason(gone, ctx), null);
    assert.ok(senderGone(gone, noDelegates));
    assert.ok(senderGone(roomMsg('tab-9', 'ok', { reply_to: 'mine-1' }), noDelegates));
    assert.ok(!senderGone(roomMsg('tab-9', 'Implementing PR 9'), noDelegates));
    assert.ok(senderGone(roomMsg('tab-9', 'Opened PR 9'), ctx), 'it may have been a delegate');
    assert.ok(!senderGone(roomMsg('guest', 'tab-1: do this'), ctx), 'here, and no member');
});

test('what somebody who is no member says to the agent is not relayed, and told apart from other talk', () => {
    const guest = ctx.occupants?.get('guest');
    assert.equal(senderNoMember(roomMsg('guest', 'tab-1: do this'), ctx), guest);
    assert.equal(senderNoMember(roomMsg('guest', 'ok', { reply_to: 'mine-1' }), ctx), guest);
    assert.equal(senderNoMember(roomMsg('guest', 'hello all'), ctx), null);
    assert.equal(senderNoMember(roomMsg('tab-3', 'tab-1: do this'), ctx), null);
    assert.equal(senderNoMember(roomMsg('tab-9', 'tab-1: do this'), ctx), null, 'not here');
    const BREAKOUT = 'agents-tab-1-tab-3@conference.example.org';
    const msg = (nick: string) => ({ id: 'b1', direction: 'incoming', conversation: BREAKOUT, nick, from: `${BREAKOUT}/${nick}`, body: 'hello all' });
    assert.equal(senderNoMember(msg('guest'), { ...ctx, breakouts: new Set([BREAKOUT]) }), guest);
    // The user is trusted by their JID, with any affiliation.
    const occupants = new Map([['jc', { nick: 'jc', jid: ctx.owner, affiliation: 'none' }]]);
    assert.equal(senderNoMember(roomMsg('jc', 'tab-1: do this'), { ...ctx, occupants }), null);
});

test("only a room message that may be the agent's needs the occupants", () => {
    const dm = { id: 'd', conversation: 'jc@example.org', from: 'jc@example.org/x', direction: 'incoming', body: 'hi' };
    assert.equal(candidate(dm, ctx), 'dm');
    assert.equal(candidate({ ...dm, conversation: 'x@example.org', from: 'x@example.org/r' }, ctx), null);
    assert.equal(candidate(roomMsg('guest', 'tab-1: do this'), ctx), 'room');
    assert.equal(candidate(roomMsg('tab-1', 'mine'), ctx), null);
});

test('a sender that may be sandboxed directs only an agent that is', () => {
    const states = [true, false, null];
    const pairs = states.flatMap((senderSandboxed) => states.map((receiverSandboxed) => ({ senderSandboxed, receiverSandboxed })));
    assert.deepEqual(
        pairs.filter((p) => !mayDirect(p)),
        [
            { senderSandboxed: true, receiverSandboxed: false },
            { senderSandboxed: true, receiverSandboxed: null },
            { senderSandboxed: null, receiverSandboxed: false },
            { senderSandboxed: null, receiverSandboxed: null },
        ],
    );
});

test("the user is told from the agents by their JID, or as the workspace room's owner", () => {
    const BREAKOUT = 'agents-tab-1-tab-3@conference.example.org';
    const occupants = new Map([
        ['jc', { nick: 'jc', jid: 'JC@example.org/phone', affiliation: 'none' }],
        ['me', { nick: 'me', jid: 'me@elsewhere.org', affiliation: 'owner' }],
        ['tab-3', { nick: 'tab-3', jid: 'w-tab-3@example.org', affiliation: 'owner' }],
    ]);
    const c = { ...ctx, occupants, breakouts: new Set([BREAKOUT]) };
    const sender = (nick: string, room = ROOM) =>
        agentSender({ ...roomMsg(nick, 'tab-1: hi'), conversation: room }, c, (jid) => jid === 'w-tab-3@example.org')?.nick ?? null;
    assert.equal(sender('jc'), null);
    assert.equal(sender('me'), null);
    assert.equal(sender('me', BREAKOUT), 'me', 'an agent elsewhere may own that room');
    assert.equal(sender('tab-3'), 'tab-3');
});

test('nick matching takes whole words and @mentions', () => {
    assert.ok(namesNick('@tab-1 please', 'tab-1'));
    assert.ok(!namesNick('tab-12 please', 'tab-1'));
    assert.ok(!namesNick('my-tab-1', 'tab-1'));
    assert.ok(namesNick('Bender, can you look?', 'bender'));
    assert.ok(!namesNick('a few benders', 'bender'));
});

test('pane text carries a marker with the sender and id', () => {
    assert.equal(formatForPane(roomMsg('tab-3', 'tab-1: a\nb'), ctx), '[room tab-3 m1]: tab-1: a b');
});

test('in a breakout room every member is relayed, with a marker naming the room', () => {
    const BREAKOUT = 'agents-tab-1-tab-3@conference.example.org';
    const b = { ...ctx, breakouts: new Set([BREAKOUT]) };
    const msg = (nick: string, body: string) => ({ id: 'b1', direction: 'incoming', conversation: BREAKOUT, nick, from: `${BREAKOUT}/${nick}`, body });
    assert.equal(relayReason(msg('tab-3', 'findings at /x'), b), 'breakout');
    assert.equal(relayReason(msg('jc', 'looks fine'), b), 'breakout');
    assert.equal(relayReason(msg('guest', 'hi'), b), null);
    assert.equal(relayReason(msg('tab-1', 'mine'), b), null);
    assert.equal(formatForPane(msg('tab-3', 'findings\nat /x'), b), `[breakout ${BREAKOUT} tab-3 b1]: findings at /x`);
    // Not one of the agent's breakouts: a room message is no DM.
    assert.equal(relayReason(msg('tab-3', 'tab-1: hi'), ctx), null);
});
