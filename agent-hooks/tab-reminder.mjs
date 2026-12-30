// PostToolUse hook (Bash) for the coordination skill: when a command sends a
// message with converse but doesn't rename the Herdr tab, remind the agent
// to rename it, with the command. Agents tend to post their status and
// forget the tab, and a reminder at that moment works however long the session
// has run. Does nothing unless coordination is always-on and Kronik is set up
// for this Herdr tab's workspace. Never blocks: any failure exits 0 with no
// output.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { flagFile, tabLabel, kronikApplies } from './session-start.mjs';

// converse options that take a value, so the word after them is not the
// subcommand.
const VALUE_OPTIONS = new Set(['--account', '--limit', '--before', '--since']);

// Whether a shell command sends a message with converse. Only a plain
// `send` counts: `drafts send` and `--help` don't.
export function sendsMessage(command) {
    for (const segment of command.split(/[;&|\n()]+/)) {
        const words = segment.trim().split(/\s+/);
        // The command itself, after any VAR=value assignments.
        const at = words.findIndex((word) => !/^\w+=/.test(word));
        if (at < 0 || !/(^|\/)converse(\.js)?$/.test(words[at])) continue;
        const rest = words.slice(at + 1);
        if (rest.some((word) => word === '--help' || word === '-h')) continue;
        for (let i = 0; i < rest.length; i++) {
            if (VALUE_OPTIONS.has(rest[i])) i++;
            else if (!rest[i].startsWith('-')) {
                if (rest[i] === 'send') return true;
                break;
            }
        }
    }
    return false;
}

export function run(input) {
    try {
        if (!fs.existsSync(flagFile())) return;
        const command = JSON.parse(input).tool_input?.command;
        if (typeof command !== 'string' || !sendsMessage(command)) return;
        if (/\b(herdr\s+tab|kronik)\s+rename\b/.test(command)) return;

        if (!kronikApplies()) return;
        const label = tabLabel();
        if (label === null) return;
        const additionalContext =
            `You posted a status to the MUC without renaming your Herdr tab, which is labelled ${JSON.stringify(label)}. ` +
            `If that message was a status update, rename the tab to match it now: kronik rename "<name>" (it puts your name in front). ` +
            `Keep it to 15 characters or fewer, and post status updates with kronik status next time, which does both.`;
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }));
    } catch {
        // Never block the session.
    }
}

// Run directly (node tab-reminder.mjs, with the hook input on stdin) as well as via import.
try {
    if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
        run(fs.readFileSync(0, 'utf8'));
    }
} catch {
    // Never block the session.
}
