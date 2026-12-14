import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composeLabel, tabNumber, freeTabNumber } from '../src/naming.js';
import { showFor } from '../src/presence.js';
import { relayReason, namesNick, formatForPane } from '../src/relay-rules.js';

test('labels keep the tab number and refuse long text', () => {
    assert.equal(composeLabel('4. old', 'CSH-175/PR 415'), '4. CSH-175/PR 415');
    assert.equal(composeLabel('5.', '5. PR 9'), '5. PR 9');
    assert.equal(composeLabel('no number', 'Wiki'), 'Wiki');
    assert.throws(() => composeLabel('1.', 'a label far too long to fit'));
    assert.equal(tabNumber('10. x'), 10);
    assert.equal(tabNumber('x'), null);
});

test('a handoff takes the lowest number no tab uses and that has an account', () => {
    assert.equal(freeTabNumber(['1. a', '2.', '4. b'], 10), 3);
    assert.equal(freeTabNumber(['1. a'], 10, (n) => n !== 2), 3);
    assert.equal(freeTabNumber(['1.', '2.'], 2), null);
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
    delegates: new Set(['tab-5']),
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

test('nick matching takes whole words and @mentions', () => {
    assert.ok(namesNick('@tab-1 please', 'tab-1'));
    assert.ok(!namesNick('tab-12 please', 'tab-1'));
    assert.ok(!namesNick('my-tab-1', 'tab-1'));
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
