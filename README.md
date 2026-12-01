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
  left labelled with just its number (`5.`) if there is one, else opens a new
  tab. Options: `--note`, `--run <skill>`, `--auto`, `--harness
  claude|codex|opencode`, `--model`, `--no-worktree`, `--dry-run`.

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
relay hands off and records presence for the agent. An agent started another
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

Three Claude Code hooks in `agent-hooks/` go with the coordination skill. They
do nothing unless `~/.claude/.coordination-always` exists (except
`stop-watch`, see below), and only inside Herdr:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume|clear|compact",
        "hooks": [{ "type": "command", "command": "node /path/to/kronik/agent-hooks/session-start.mjs" }]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Bash",
        "hooks": [{ "type": "command", "command": "node /path/to/kronik/agent-hooks/tab-reminder.mjs" }]
      }
    ],
    "SessionEnd": [
      { "hooks": [{ "type": "command", "command": "node /path/to/kronik/agent-hooks/stop-watch.mjs" }] }
    ]
  }
}
```

- **`session-start.mjs`** injects the skill, with the tab's XMPP account,
  room and your JID, and the tab's rename command. The account is
  `CONVERSE_ACCOUNT` when set (Kronik sets it in the tabs it starts), else
  `<workspace>-tab-<N>` from the Herdr labels, and the room and JID come from
  its converse config. In Claude Code it exports `CONVERSE_ACCOUNT`,
  `CONVERSE_ROOM` and `CONVERSE_OWNER` for the session's commands. Where
  `kronik check` passes, it uses the Kronik banner and runs `kronik fresh`.
- **`tab-reminder.mjs`** reminds an agent that posted with `converse` without
  renaming its tab, with the exact rename command.
- **`stop-watch.mjs`** stops the session's `converse watch` loops when a
  session ends (`/clear` ends the session, not the process), so they don't
  race the next session's watcher. It runs without the flag file, and needs
  `ps`.

### Coordination config

Workspaces that don't use Kronik yet are configured in
`~/.claude/.coordination-config` (all optional):

```ini
workspace=Project A
workspace=Project B
muc_service=conference.example.org
xmpp_server=example.org
```

| Key | Effect |
|---|---|
| `workspace` | Limits the skill to these Herdr workspace labels, matched exactly; repeat for each. Without any, it applies in every workspace. A workspace listed in Kronik's config always applies. |
| `muc_service` | Gives the room `<workspace>-agents@<muc_service>` to an account whose converse config names none. |
| `xmpp_server` | Tells agents which server their account is on. |

`skills/coordination/scripts/coord-workspace-check` exits 0 if the skill
applies in the current workspace (without Kronik).

## Development

```sh
herdr plugin link ~/src/xmpp/kronik
npm test
```
