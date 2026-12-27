import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeDraft, undimmed } from '../dist/relay.js';

// The bottom of Claude Code's screen, as `herdr pane read --ansi` gives it
// (Claude Code 2.1.333).
const RULE = '─'.repeat(40);
const screen = (...input: string[]) =>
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

test('undimmed: only SGR 2 is dim, not a 2 inside a colour', () => {
    assert.equal(undimmed('\x1b[38;2;255;255;255mhello\x1b[0m'), 'hello');
    assert.equal(undimmed('\x1b[48;2;55;55;55m!\x1b[0m ls'), '! ls');
    assert.equal(undimmed('\x1b[38;5;2mgreen'), 'green');
    assert.equal(undimmed('a\x1b[2mdim\x1b[22mb'), 'ab');
    assert.equal(undimmed('a\x1b[1;2mdim\x1b[mb'), 'ab');
});

test('claudeDraft: coloured drafts, long drafts, and rules in a reply', () => {
    assert.equal(claudeDraft(screen('❯\u00a0\x1b[38;2;255;105;180m! ls\x1b[0m')), true, 'bash mode, in truecolor');
    // Bash mode, as drawn: its prompt is a pink "!".
    assert.equal(claudeDraft(screen('\x1b[0m\x1b[38;2;253;93;177m!\u00a0\x1b[0mls')), true, 'bash mode');
    const long = Array.from({ length: 40 }, (_, i) => `  line ${i}`);
    assert.equal(claudeDraft(screen('❯\u00a0start', ...long)), true);
    // A rule in the reply, and the box's top rule carrying a label.
    const labelled = (input: string) => ['● text', RULE, 'more reply', `── label ${RULE}`, input, RULE, '  status'].join('\r\n');
    assert.equal(claudeDraft(labelled('❯\u00a0')), false);
    assert.equal(claudeDraft(labelled('❯\u00a0a draft')), true);
    // A border drawn dim is still a border.
    const dimRule = `\x1b[2m${RULE}\x1b[0m`;
    assert.equal(claudeDraft(['● ok', dimRule, '❯\u00a0a draft', dimRule].join('\r\n')), true);
    assert.equal(claudeDraft(screen('>\u00a0older prompt')), true, 'older prompt glyph');
});
