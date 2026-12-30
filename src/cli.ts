import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { postStatus, markFresh, renameOwnTab, ownTab, workspaceTabs, workspaceTabDetails } from './status.js';
import { handoff, validate, exitCodeFor } from './handoff.js';
import { request, NoAnswerError, unreachable, type Answer, type Results } from './relay-socket.js';
import { runHook } from './hook.js';
import { runRelay, ensureRelay, stopRelay, relayPid, logFile } from './relay.js';
import { loadConfig, noRoom } from './config.js';
import { ownWorkspace } from './workspace.js';
import * as herdr from './herdr.js';
import { sandboxCommand } from './sandbox.js';
import { startDockerProxy } from './docker/start.js';
import { setupDir, setupSandbox } from './setup.js';
import { sandboxLines, setupWorkspace } from './setup-workspace.js';
import { checkNewTab } from './new-tab.js';
import { ask } from './ask.js';
import { installSkills } from './skills.js';
import { installHooks } from './claude-hooks.js';
import { nameLines } from './names.js';
import { codeOf, exitOf, fields, messageOf } from './json.js';

const USAGE = `Usage: kronik <command> [arguments]

Agent coordination over XMPP, in Herdr.

Commands:
  status <message> <label>
                    Title this tab "<name>: <label>", with this agent's name
                    (a tab with more agents shows only their names),
                    post <message> to the workspace room and make it the
                    presence text
  rename <label>    Title this tab "<name>: <label>"
  name              Print this agent's name
  tab               Print this tab's label
  tabs [--json]     Print the labels of this workspace's tabs, one a line.
                    With --json, one object a line: tab (its id), label, own
                    (whether it's this tab) and agents, a list with one for
                    each pane that has or had an agent: name, account, own
                    (whether it's this agent), title (the one it gave the tab,
                    which a tab with more agents doesn't show, or null), state
                    (Herdr's status of the agent, "unknown" while it starts or
                    if Herdr can't see it, or null when it has exited) and repo
                    (the main checkout of the repo its pane's shell is in, or
                    null)
  fresh             Show this agent as looking for work (for a SessionStart hook)
  handoff [options] <ref>
                    Start an agent in a tab of its own, or with --split in
                    a pane of this one, and give it <ref>: a ticket key
                    (PROJ-180), a PR ("PR 415"), or a GitHub issue ("#17" in
                    the repo it starts in, or "owner/repo#17"). Quote the last
                    two: a shell takes a bare #17 as a comment. Options:
                      --note <text>      one line for the new agent (alone: no ref)
                      --run <skill>      a skill for it to run on the PR
                      --auto             run that skill with --auto
                      --harness <name>   claude (default), codex or opencode
                      --model <name>     the model for the agent
                      --repo <dir>       start in that repo's checkout (and a
                                         worktree of it), not this one
                      --no-worktree      start in the checkout, not a worktree
                      --breakout         talk with it in a room of your own,
                                         not the workspace room
                      --split right|down start it in this tab: in a pane an
                                         earlier --split opened, if its agent
                                         has exited, else in a new pane to the
                                         right of this one or below it
                      --resume <id>      in place of a <ref>: resume that Claude
                                         session, in the directory it ran in:
                                         give a worktree with --repo. Goes only
                                         with --repo, --model, --split and
                                         --dry-run
                      --dry-run          print what would be started
  sandbox <harness> [-w [<name>]] [--workspace <name>] [-- args]
                    Start an agent in this terminal inside Kronik's sandbox
                    (Linux), with its XMPP account and Kronik's relay, set up by
                    the workspace's sandbox block in Kronik's config. With -w
                    (--worktree), in the git worktree named after the agent,
                    made if it isn't there. With an agent's name, it starts as
                    that agent, unless that one runs already. Any
                    other name is just the worktree's. Outside Herdr, the
                    workspace is the one that lists the repo or directory in its
                    "dirs", or the one that --workspace names. Kronik reads
                    options up to a --, and the rest is the harness's,
                    which starts in the worktree (relative paths too)
  setup [<workspace>]
                    Give the workspace (this one by default) a sandbox block
                    in Kronik's config, so its agents start sandboxed (on
                    Linux: elsewhere it adds none). Outside Herdr, also add the
                    repo it is run in to the workspace's "dirs" there, which
                    say whose a directory is.
                    Any setup also links Kronik's skills and converse's into
                    Claude Code, Codex and OpenCode, and offers to add its hooks to
                    Claude Code's settings.json
  setup [<workspace>] --room <jid> --agents <n> [options]
                    Also list the workspace in that config, write a converse
                    config for each of <n> agent accounts, and create the
                    room, members only, or repair it. Run it yourself, not
                    through an agent. Run again, it adds only what is missing.
                    It registers the accounts too, if your server gives your
                    account invites. Later, an agent that starts when none is
                    free gets a new one, up to "max_agents" in the workspace's
                    entry in that config (default: 10). Options:
                      --as <account>     your own converse account, which owns
                                         the room (default: the one that isn't
                                         an agent's)
                      --invites-as <account>
                                         your converse account on the agents'
                                         server, to ask for invites as
                                         (default: the one of --as)
                      --owner <jid>      your JID, whom the agents obey
                                         (default: the one agents' accounts
                                         there have, or else yours)
                      --domain <domain>  the agents' server (default: yours)
                      --websocket-url <url>
                                         that server's websocket URL (default:
                                         your account's, on the same domain)
  names             List every workspace's room and its agents, by name, with
                    their addresses
  check [--workspace <name>]
                    Exit 0 if Kronik is set up here: in this Herdr workspace,
                    or outside Herdr, for the workspace that lists this repo or
                    directory in its "dirs", or for the one named
  account           Print this agent's XMPP account, or exit 1 if it has none
  relay start|stop|status|run
                    Manage the relay, which types room messages into panes
                    and acts for agents on their sockets (KRONIK_SOCKET)
  hook              Run by the Herdr plugin's hooks

With KRONIK_SOCKET set, as in a sandbox, every command an agent runs asks the
relay, so the agent needs no way to Herdr.

Exit codes: 0 ok, 1 error, 2 bad usage, 3 no XMPP account for another
agent: each has a running one, or there are none.
`;

/** What a part of `kronik setup` says. */
interface Report {
    lines?: string[];
    problems: string[];
    hint?: string;
    ok: boolean;
}

function fail(msg: string, code = 1): never {
    process.stderr.write(`kronik: ${msg}\n`);
    process.exit(code);
}

/** The last of `kronik setup`, whatever the workspace: the user's harnesses, and whether new tabs find what agents need. */
async function setupUser(): Promise<void> {
    const terminal = process.stdin.isTTY && process.stdout.isTTY;
    const parts: Record<string, () => Report | Promise<Report>> = {
        skills: installSkills,
        hooks: () => installHooks(terminal ? ask : null),
        'new tabs': checkNewTab,
    };
    const good: string[] = [];
    for (const [name, check] of Object.entries(parts)) {
        const { lines = [], problems, hint, ok } = await check();
        for (const line of lines) console.log(line);
        for (const p of problems) console.error(`kronik: ${p}`);
        if (hint) console.log(hint);
        if (ok) good.push(name);
    }
    // So that a run with nothing to change doesn't look as if it checked nothing.
    if (good.length) {
        const list = new Intl.ListFormat('en-GB').format(good);
        console.log(`${list[0].toUpperCase()}${list.slice(1)}: ${good.length > 1 ? 'all ' : ''}in order.`);
    }
}

const [cmd, ...args] = process.argv.slice(2);

try {
    switch (cmd) {
        case 'status': {
            if (args.length !== 2 || !args[0] || !args[1]) fail('usage: kronik status <message> <label>', 2);
            await postStatus(args[0], args[1]);
            break;
        }
        case 'rename':
            if (args.length !== 1 || !args[0]) fail('usage: kronik rename <label>', 2);
            console.log(`Renamed tab to "${await renameOwnTab(args[0])}"`);
            break;
        case 'tab':
            console.log((await ownTab()).label);
            break;
        case 'tabs':
            if (args.length > 1 || (args[0] && args[0] !== '--json')) fail('usage: kronik tabs [--json]', 2);
            if (args[0]) for (const tab of await workspaceTabDetails()) console.log(JSON.stringify(tab));
            else for (const label of await workspaceTabs()) console.log(label);
            break;
        case 'fresh':
            await markFresh();
            break;
        case 'handoff': {
            const { values, positionals } = parseArgs({
                args,
                allowPositionals: true,
                options: {
                    note: { type: 'string' },
                    run: { type: 'string' },
                    auto: { type: 'boolean' },
                    harness: { type: 'string' },
                    model: { type: 'string' },
                    'no-worktree': { type: 'boolean' },
                    repo: { type: 'string' },
                    resume: { type: 'string' },
                    breakout: { type: 'boolean' },
                    split: { type: 'string' },
                    'dry-run': { type: 'boolean' },
                },
            });
            if (positionals.length > 1) fail('give one ticket key, PR or GitHub issue (quote "PR 415" and "#17")', 2);
            const opts = {
                ref: positionals[0],
                note: values.note,
                run: values.run?.replace(/^\//, ''),
                auto: values.auto,
                harness: values.harness,
                model: values.model,
                worktree: !values['no-worktree'],
                // The shell leaves ~ alone in --repo=~/x.
                repo: values.repo === undefined ? undefined : resolve(values.repo.replace(/^~(?=\/|$)/, homedir())),
                resume: values.resume,
                breakout: values.breakout,
                split: values.split,
                dryRun: values['dry-run'],
            };
            const socket = process.env.KRONIK_SOCKET;
            if (socket) {
                // The relay hands off for this agent, from outside any sandbox.
                validate(opts);
                let answer: Answer;
                try {
                    answer = await request(socket, 'handoff', opts);
                } catch (e) {
                    if (e instanceof NoAnswerError) {
                        fail(`${messageOf(e)}. The handoff may still start, so check the tabs before trying again.`);
                    }
                    if (!unreachable(e)) fail(`Kronik's relay can't be reached at ${socket}: ${messageOf(e)}`);
                    // No relay: hand off here, which works where Kronik's
                    // state can be read.
                    const why = `Kronik's relay can't be reached at ${socket} (${messageOf(e)})`;
                    try {
                        console.log((await handoff(opts)).output);
                    } catch (local) {
                        fail(`${why}, and handing off here failed: ${messageOf(local)}`, exitCodeFor(local));
                    }
                    break;
                }
                if (!answer.ok) fail(answer.error?.message ?? 'the relay refused the handoff', answer.error?.exit ?? 1);
                console.log(fields(answer.result, "the relay's answer", ['output']).output);
            } else {
                console.log((await handoff(opts)).output);
            }
            break;
        }
        case 'sandbox': {
            const { file, argv, env, warnings, notice, docker } = await sandboxCommand(args);
            for (const w of notice ? [...warnings, notice] : warnings) console.error(`kronik sandbox: ${w}`);
            const warning = docker && (await startDockerProxy(docker));
            if (warning) console.error(`kronik sandbox: ${warning}`);
            process.execve!(file, argv, env);
            break;
        }
        case 'setup': {
            const { values, positionals } = parseArgs({
                args,
                allowPositionals: true,
                options: {
                    room: { type: 'string' },
                    agents: { type: 'string' },
                    as: { type: 'string' },
                    'invites-as': { type: 'string' },
                    owner: { type: 'string' },
                    domain: { type: 'string' },
                    'websocket-url': { type: 'string' },
                },
            });
            if (positionals.length > 1) fail('usage: kronik setup [<workspace>] [--room <jid> --agents <n> [options]]', 2);
            if (!Object.keys(values).length) {
                const sandbox = setupSandbox(positionals[0]);
                const { lines, problems, hint } = setupDir(sandbox.workspace);
                for (const line of [...sandboxLines(sandbox), ...lines, ...(hint ? [hint] : [])]) console.log(line);
                for (const p of problems) console.error(`kronik: ${p}`);
                await setupUser();
                break;
            }
            const { 'websocket-url': websocketUrl, 'invites-as': invitesAs, ...rest } = values;
            const { lines, problems, ok } = await setupWorkspace({ workspace: positionals[0], websocketUrl, invitesAs, ...rest });
            for (const line of lines) console.log(line);
            for (const p of problems) console.error(`kronik: ${p}`);
            await setupUser();
            if (!ok) process.exitCode = 1;
            break;
        }
        case 'check': {
            const { workspace: name } = parseArgs({ args, options: { workspace: { type: 'string' } } }).values;
            if (name !== undefined && (process.env.KRONIK_SOCKET || herdr.inHerdr())) {
                fail("--workspace is for a terminal outside Herdr: this agent's workspace is settled already", 2);
            }
            if (process.env.KRONIK_SOCKET) {
                // The relay answers only for the accounts of configured workspaces.
                if (!(await ownTab()).account) fail("Kronik isn't set up for this pane", 1);
                break;
            }
            const { ws, workspace, problems } = ownWorkspace(loadConfig(), name);
            for (const p of problems) console.error(`kronik: ${p}`);
            if (!ws.room) fail(noRoom(ws.label), 1);
            if (workspace && ws.label !== workspace.label) {
                console.error(`kronik: workspace "${workspace.label}" uses the config entry "${ws.label}", from before it was renamed`);
            }
            break;
        }
        case 'names': {
            if (args.length) fail('usage: kronik names', 2);
            for (const line of nameLines()) console.log(line);
            break;
        }
        case 'name':
        case 'account': {
            let tab: Partial<Results['tab']> = {};
            try {
                tab = await ownTab({ assign: true });
            } catch (e) {
                // Through the relay, its answer says why.
                if (process.env.KRONIK_SOCKET) throw e;
                // Not in a Herdr pane.
            }
            if (!tab.account) fail('no XMPP account for this pane', 1);
            console.log(cmd === 'name' ? tab.nick : tab.account);
            break;
        }
        case 'relay': {
            const sub = args[0] ?? 'status';
            if (sub === 'run') await runRelay();
            else if (sub === 'start') console.log(`relay running, pid ${ensureRelay()}`);
            else if (sub === 'stop') console.log(stopRelay() ? 'relay stopped' : 'relay was not running');
            else if (sub === 'status') {
                const pid = relayPid();
                console.log(pid ? `relay running, pid ${pid}, log ${logFile()}` : 'relay not running');
                if (!pid) process.exit(1);
            } else fail('usage: kronik relay start|stop|status|run', 2);
            break;
        }
        case 'hook':
            runHook();
            break;
        case '--version':
        case '-v':
            console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
            break;
        case undefined:
        case 'help':
        case '--help':
        case '-h':
            process.stdout.write(USAGE);
            break;
        default:
            fail(`unknown command "${cmd}"; see kronik --help`, 2);
    }
} catch (e) {
    fail(messageOf(e), codeOf(e)?.startsWith('ERR_PARSE_ARGS') ? 2 : (exitOf(e) ?? exitCodeFor(e)));
}
