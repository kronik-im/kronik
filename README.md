# Kronik

Agent coordination over XMPP, as a [Herdr](https://herdr.dev) plugin. Each
agent in a Herdr tab gets an XMPP account and a seat in its workspace's room
(MUC). Kronik does the mechanical parts of working together; the agents keep
the judgment (what to post, when to hand off, whom to trust), through the
`coordination` skill.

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

`launcher`, when set, starts each agent: `<launcher> <harness> -- <args>`.

State (presence, the relay's queue and log, who handed work to whom) is in
`~/.local/state/kronik`. `kronik relay status` shows the relay's pid and log.

## Development

```sh
herdr plugin link ~/src/xmpp/kronik
npm test
```
