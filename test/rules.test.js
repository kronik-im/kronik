import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composeLabel, accountNumber, nameInAccount, looksLikeAgents, inOrder, agentName } from '../src/naming.js';
import { showFor } from '../src/presence.js';
import { relayReason, candidate, senderGone, senderNoMember, namesNick, formatForPane } from '../src/relay-rules.js';

test("titles show the agent's name, once, and refuse long text", () => {
    assert.equal(composeLabel('bender', 'PROJ-175/PR 415'), 'bender: PROJ-175/PR 415');
    assert.equal(composeLabel('bender', 'bender: PR 9'), 'bender: PR 9');
    assert.equal(composeLabel('bender', '5. PR 9'), 'bender: PR 9');
    assert.equal(composeLabel(null, 'Wiki'), 'Wiki');
    assert.equal(composeLabel('garfield', 'x'.repeat(20)), `garfield: ${'x'.repeat(20)}`, 'the name comes on top of the 20');
    assert.throws(() => composeLabel('bender', 'a label far too long to fit'));
    assert.throws(() => composeLabel('bender', 'bender:'), /empty/);
});

test("a workspace's accounts are those with its prefix and an agent's name, or a number", () => {
    assert.equal(accountNumber('kronik', 'kronik-tab-12'), 12);
    for (const other of ['kronik-test-tab-1', 'kronik-tab-0', 'kronik-tab-03', 'kronik-tab-', 'kronik-bender', 'jc', null]) {
        assert.equal(accountNumber('kronik', other), null, other);
    }
    assert.equal(nameInAccount('kronik', 'kronik-bender'), 'bender');
    for (const other of ['kronik-web-bender', 'kronik-Bender', 'kronik-al', 'kronik-', 'kronik', 'kronik-tab-3', 'xkronik-bender', null]) {
        assert.equal(nameInAccount('kronik', other), null, other);
    }
    assert.ok(looksLikeAgents('kronik', 'kronik-bender') && looksLikeAgents('kronik', 'kronik-tab-3') && !looksLikeAgents('kronik', 'jc'));
    assert.deepEqual(inOrder('k', ['k-yoda', 'k-tab-10', 'k-gort', 'k-tab-2']), ['k-tab-2', 'k-tab-10', 'k-gort', 'k-yoda']);
    assert.equal(agentName('k', 'k-tab-4', 'bender'), 'bender');
    for (const nick of ['yoda', null]) assert.equal(agentName('k', 'k-yoda', nick), 'yoda');
    for (const bad of [null, 'tab-9', '../x', 'a b', 'Bender', 'al']) assert.equal(agentName('k', 'k-tab-4', bad), 'tab-4');
});

test('Herdr status maps to show, and a fresh session keeps chat while idle', () => {
    assert.equal(showFor('working', 'chat'), 'dnd');
    assert.equal(showFor('blocked', 'dnd'), 'away');
    assert.equal(showFor('idle', 'dnd'), 'online');
    assert.equal(showFor('idle', 'chat'), null);
    assert.equal(showFor('unknown', 'dnd'), null);
});

const ROOM = 'agents@conference.example.org';
const ctx = {
    nick: 'tab-1',
    room: ROOM,
    owner: 'jc@example.org',
    occupants: new Map([
        ['tab-3', { jid: 'w-tab-3@example.org', affiliation: 'member' }],
        ['tab-5', { jid: 'w-tab-5@example.org', affiliation: 'member' }],
        ['jc', { jid: 'jc@example.org', affiliation: 'owner' }],
        ['guest', { jid: 'guest@elsewhere.org', affiliation: 'none' }],
    ]),
    ownIds: new Set(['mine-1']),
    delegates: new Set(['w-tab-5@example.org']),
};
const roomMsg = (nick, body, extra = {}) => ({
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
    const noDelegates = { ...ctx, delegates: new Set() };
    const gone = roomMsg('tab-9', 'tab-1: hold off');
    assert.equal(relayReason(gone, ctx), null);
    assert.ok(senderGone(gone, noDelegates));
    assert.ok(senderGone(roomMsg('tab-9', 'ok', { reply_to: 'mine-1' }), noDelegates));
    assert.ok(!senderGone(roomMsg('tab-9', 'Implementing PR 9'), noDelegates));
    assert.ok(senderGone(roomMsg('tab-9', 'Opened PR 9'), ctx), 'it may have been a delegate');
    assert.ok(!senderGone(roomMsg('guest', 'tab-1: do this'), ctx), 'here, and no member');
});

test('what somebody who is no member says to the agent is not relayed, and told apart from other talk', () => {
    const guest = ctx.occupants.get('guest');
    assert.equal(senderNoMember(roomMsg('guest', 'tab-1: do this'), ctx), guest);
    assert.equal(senderNoMember(roomMsg('guest', 'ok', { reply_to: 'mine-1' }), ctx), guest);
    assert.equal(senderNoMember(roomMsg('guest', 'hello all'), ctx), null);
    assert.equal(senderNoMember(roomMsg('tab-3', 'tab-1: do this'), ctx), null);
    assert.equal(senderNoMember(roomMsg('tab-9', 'tab-1: do this'), ctx), null, 'not here');
    const BREAKOUT = 'agents-tab-1-tab-3@conference.example.org';
    const msg = (nick) => ({ id: 'b1', direction: 'incoming', conversation: BREAKOUT, nick, from: `${BREAKOUT}/${nick}`, body: 'hello all' });
    assert.equal(senderNoMember(msg('guest'), { ...ctx, breakouts: new Set([BREAKOUT]) }), guest);
    // The user is trusted by their JID, with any affiliation.
    const occupants = new Map([['jc', { jid: ctx.owner, affiliation: 'none' }]]);
    assert.equal(senderNoMember(roomMsg('jc', 'tab-1: do this'), { ...ctx, occupants }), null);
});

test("only a room message that may be the agent's needs the occupants", () => {
    const dm = { id: 'd', conversation: 'jc@example.org', from: 'jc@example.org/x', direction: 'incoming', body: 'hi' };
    assert.equal(candidate(dm, ctx), 'dm');
    assert.equal(candidate({ ...dm, conversation: 'x@example.org', from: 'x@example.org/r' }, ctx), null);
    assert.equal(candidate(roomMsg('guest', 'tab-1: do this'), ctx), 'room');
    assert.equal(candidate(roomMsg('tab-1', 'mine'), ctx), null);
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
    const msg = (nick, body) => ({ id: 'b1', direction: 'incoming', conversation: BREAKOUT, nick, from: `${BREAKOUT}/${nick}`, body });
    assert.equal(relayReason(msg('tab-3', 'findings at /x'), b), 'breakout');
    assert.equal(relayReason(msg('jc', 'looks fine'), b), 'breakout');
    assert.equal(relayReason(msg('guest', 'hi'), b), null);
    assert.equal(relayReason(msg('tab-1', 'mine'), b), null);
    assert.equal(formatForPane(msg('tab-3', 'findings\nat /x'), b), `[breakout ${BREAKOUT} tab-3 b1]: findings at /x`);
    // Not one of the agent's breakouts: a room message is no DM.
    assert.equal(relayReason(msg('tab-3', 'tab-1: hi'), ctx), null);
});
