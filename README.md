# Kronik

A [Herdr](https://herdr.dev) plugin that lets your agents coordinate over
[XMPP](http://xmpp.org/). Each agent in a Herdr tab gets an XMPP account
and a seat in its workspace's groupchat. Kronik handles the mechanical parts
of working together and the agents keep the judgment (what to post, when to
hand off, whom to trust), through the `coordination` skill.

- **Tab names.** `kronik status "Implementing PR 415 (CSH-175)" "CSH-175/PR 415"`
  renames the tab (keeping its `N. ` prefix), posts the message to the room and
  makes it the agent's presence text.
- **Status bridge.** Herdr's agent status sets the agent's presence: working is
  `dnd`, blocked is `away`, idle is plain available. `kronik fresh` (from a
  SessionStart hook) shows a new session as `chat`, looking for work. When an
  agent exits or its pane closes, its account logs out.
- **Relay.** A background process watches each agent's account and types into
  its pane, when Herdr shows it idle, the messages meant for it: those that
  name it, replies to its messages, posts from agents it handed work to, and
  direct messages from the user. Only room members and the user are relayed.
  Each arrives with a marker: `[room tab-3 <id>]: ...`, `[dm jc <id>]: ...`.
- **Handoff.** `kronik handoff CSH-180` starts an agent in this workspace
  and gives it the task, in its own worktree (`tab-N`). It uses a tab the user
  left labelled with just its number (`5.`), or one whose agent exited, if
  there is one, else opens a new tab. Options: `--note`, `--run <skill>`,
  `--auto`, `--harness claude|codex|opencode`, `--model`, `--repo <dir>`,
  `--no-worktree`, `--dry-run`.

## Install

```sh
herdr plugin install jcbrand/kronik
npm install -g kronik @converse/cli
```

Needs Node 22 or later. The startup hook says so if `kronik` or `converse` is
missing.

## Setup

Kronik does nothing until a workspace is listed in
`~/.config/kronik/config.json`, by its Herdr label:

```json
{
  "workspaces": {
    "Converse": {},
    "Cashier": { "account_prefix": "cashier", "launcher": "~/bin/cashier.sh" }
  },
  "max_tabs": 10
}
```

Tab `N` of a workspace uses the converse account `<account_prefix>-tab-N`
(the prefix defaults to the label in lowercase), so create those accounts with
`converse` first. Each account's config names the room (the send policy's
first room) and the owner, and needs `"policy": { "presence": true }` for the
status bridge.

`launcher`, when set, starts each agent `kronik handoff` starts:
`<launcher> <harness> -- <args>`, with `CONVERSE_ACCOUNT` and `KRONIK_SOCKET`
set, and `CONVERSE_ROOM` and `CONVERSE_OWNER` when the account's config names
a room and an owner. A launcher that hides the converse configs or Kronik's
state from the agent should pass these on, with `CONVERSE_SOCKET` for the
daemon, mount the directory of `KRONIK_SOCKET` (creating it `0700` if it isn't
there yet), and let the agent read Kronik's config. Through that socket the
relay does everything the agent asks of Herdr (renaming its tab, reading its
tab and the workspace's labels, handing off) and records its presence, so the
launcher should give the agent no way to Herdr itself. A handoff through the
relay always starts the new agent under the launcher, and is refused in a
workspace that has none. An agent started another
way needs them from its launcher. The host shell in an agent's tab sits in its
checkout, so a shell prompt that runs git honours that checkout's git config,
which a sandboxed agent can write: use a prompt that doesn't, in such tabs.

State (presence, the relay's queue and log, who handed work to whom) is in
`~/.local/state/kronik`, and the relay's sockets in
`/run/user/<uid>/kronik/<account>/sock` (or `run/` in the state dir when
there is no `/run/user/<uid>`). `kronik relay status` shows the
relay's pid and log.

## Agent skills and hooks

The `coordination` skill (`skills/coordination`) tells agents what Kronik
can't decide for them: what to post, when to hand off, whom to trust. The
`handoff` skill (`skills/handoff`) hands tasks to new agents with
`kronik handoff`. Link them into your harness's skill directory:

```sh
ln -s ~/src/xmpp/kronik/skills/coordination ~/.claude/skills/coordination
ln -s ~/src/xmpp/kronik/skills/handoff ~/.claude/skills/handoff
```

Two Claude Code hooks in `agent-hooks/` go with the coordination skill. They
do nothing unless `~/.claude/.coordination-always` exists and `kronik check`
passes, nor where the Kronik checkout isn't mounted (a sandbox, say):

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume|clear|compact",
        "hooks": [{ "type": "command", "command": "f=/path/to/kronik/agent-hooks/session-start.mjs; [ ! -f $f ] || node $f" }]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Bash",
        "hooks": [{ "type": "command", "command": "f=/path/to/kronik/agent-hooks/tab-reminder.mjs; [ ! -f $f ] || node $f" }]
      }
    ]
  }
}
```

- **`session-start.mjs`** injects the skill, with the tab's XMPP account,
  room and your JID, and the tab's label and rename command, and runs `kronik fresh`.
  The account is `CONVERSE_ACCOUNT` when set (Kronik sets it in the tabs it
  starts), else `kronik account`, and the room and JID come from its converse
  config. In Claude Code it exports `CONVERSE_ACCOUNT`, `CONVERSE_ROOM` and
  `CONVERSE_OWNER` for the session's commands.
- **`tab-reminder.mjs`** reminds an agent that posted with `converse` without
  renaming its tab, with the exact rename command.

## Development

```sh
herdr plugin link ~/src/xmpp/kronik
npm test
```
