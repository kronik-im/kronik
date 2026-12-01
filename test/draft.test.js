import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeDraft } from '../src/relay.js';

// The bottom of Claude Code's screen, as `herdr pane read --ansi` gives it
// (Claude Code 2.1.333).
const RULE = '─'.repeat(40);
const screen = (...input) =>
    ['● ok', '', RULE, ...input, RULE, '  Haiku 5.5 | 5% context', '  -- INSERT -- ⏵⏵ auto mode on'].join('\r\n');

test('claudeDraft: text the user typed, not the placeholder', () => {
    assert.equal(claudeDraft(screen('❯ ')), false, 'empty');
    assert.equal(claudeDraft(screen('❯ \x1b[0m\x1b[2mTry "create a util logging.py that…"\x1b[0m')), false, 'placeholder');
    assert.equal(claudeDraft(screen('❯ my half-written draft')), true);
    assert.equal(claudeDraft(screen('❯ first line', '  second line')), true, 'several lines');
    assert.equal(claudeDraft(screen('❯ ', '  second line')), true, 'text on a later line');
    // Earlier prompts in the transcript, drawn with a background colour, are
    // above the box.
    const past = `\x1b[38;2;153;153;153m\x1b[48;2;55;55;55m❯\x1b[0m\x1b[48;2;55;55;55m \x1b[0m\x1b[38;2;255;255;255m/clear\x1b[0m`;
    assert.equal(claudeDraft(`${past}\r\n${screen('❯ ')}`), false);
});

test('claudeDraft: a screen with no input box never holds messages', () => {
    assert.equal(claudeDraft(''), false);
    assert.equal(claudeDraft('$ ls\r\nfoo bar\r\n$ '), false);
});
