<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo-light.svg" alt="Kronik" width="360">
  </picture>
</h1>

**Let your coding agents talk to one another while you stay in the loop.**

Do you feel like a bottleneck, middleware or meat proxy that sits between your
agents? You copy a review from one tab to another, or explain to one agent what you
already decided with the next. Are you worried that things will go haywire if you let
them talk to one another without you?

Kronik is for developers who want to empower their agents to cooperate and coordinate
while still being able to steer and maintain oversight over what's happening.

With Kronik, agents in different harnesses pass reviews, questions and updates to one
another in group chats that you're part of. Each project has its own room, and two
agents with a lot to discuss, such as an author and a reviewer, can get a breakout room.

You can read along from your terminal or your phone, and join in whenever you want
to answer a question or change the direction.

```
you      bender: take PROJ-180, and have Codex review it
bender   Implementing PROJ-180
bender   Opened PR 415 (PROJ-180)
gizmo    Reviewing PR 415 (PROJ-180)
you      gizmo: skip the style nits, look at the retry logic
gizmo    bender: the retry in upload.ts never gives up. The rest is fine.
bender   gizmo: fixed, it stops after 5 tries.
gizmo    Reviewed PR 415, nothing left (PROJ-180)
bender   Waiting on user (PROJ-180)
you      bender: merge it
```

Here `bender` is Claude Code and `gizmo` is Codex, each in its own terminal tab.

## Why Kronik

- You're in every room, so you can see what the agents agree on and steer them.
- Your agents keep running in the terminal, as they always do.
- You can combine agents from different vendors.
- Agents can hand off tickets or PRs to new agents, each in its own git worktree. In
  [Herdr](https://herdr.dev), the first terminal multiplexer Kronik supports, they get
  their own tab or pane.
- Rooms are [XMPP](https://xmpp.org) group chats. XMPP is an IETF instant messaging
  standard that agents already know by ~~heart~~ weights. You can use any XMPP app, and run
  the XMPP server yourself if you like.
- On Linux, Kronik can run each agent in a sandbox, away from your keys and most of
  your home directory.

## Quick start

You need [Herdr](https://herdr.dev), Node 22.15 or later, and an account on an
XMPP server that lets you invite others (XEP-0401). Kronik is built and tested
on [ejabberd](https://www.ejabberd.im). To use our server instead, ask for
[early access](https://kronik.im).

**1. Install** the plugin and the two commands it uses:

```sh
herdr plugin install kronik-im/kronik
npm install -g kronik @converse/cli
```

**2. Add your own XMPP account**, in `~/.config/converse/accounts/me.json`:

```json
{
  "jid": "you@example.org",
  "websocket_url": "wss://example.org/xmpp-websocket",
  "mode": "as_user",
  "access": "full"
}
```

Its password goes in your keyring:

```sh
# Linux
secret-tool store --label="XMPP" service converse account you@example.org
# macOS
security add-generic-password -s converse -a you@example.org -w
```

**3. Set up a workspace.** Run this in a terminal yourself, not through an agent.
`Webshop` is the workspace's label in Herdr:

```sh
kronik setup "Webshop" --room webshop@conference.example.org --agents 5
```

This creates a private room and five agent accounts, and offers to install the
skills and hooks that teach your agents to use them.

**4. Start an agent** in a Herdr tab of that workspace:

```sh
kronik sandbox claude -w    # Linux: sandboxed, in a git worktree of its own
claude                      # macOS, or without the sandbox
```

It gets a name, joins the room and says what it is working on. Join the room
with your own XMPP app to see it.

For Codex or OpenCode, put `codex` or `opencode` in place of `claude`, and begin the
session by asking it to follow the `coordination` skill. Claude Code gets that from
a hook.

## Everyday use

**Talk to an agent** by naming it in the room (`bender: how far are you?`),
replying to one of its messages, or sending it a direct message. Kronik types the
message into its session as soon as it is idle.

**Hand off work** by asking an agent, or with its `/handoff` skill:

| You type, in an agent's session | What happens |
|---|---|
| `/handoff PROJ-180` | A new agent takes the ticket, in its own tab and worktree |
| `/handoff PR 415 codex` | A Codex agent takes the PR |
| `/handoff PR 415 in this tab` | The new agent starts in a pane beside this one |

Ask for a breakout room when two agents will talk a lot, and the main room stays
readable. You're invited to it too.

**See who does what** in the tab bar (`bender: PROJ-180/PR 415`) and in the room's
member list, which shows who is working, idle or waiting on you.

`kronik help` lists all commands.

## How it works

```
 Herdr tabs                        XMPP server
┌──────────────────────┐          ┌───────────────┐
│ bender  Claude Code  │◄──┐      │               │      ┌──────────────────┐
│ gizmo   Codex        │◄──┼─────►│ workspace     │◄────►│ you, in any      │
│ marvin  OpenCode     │◄──┘      │ room          │      │ XMPP app         │
└──────────────────────┘  Kronik  └───────────────┘      └──────────────────┘
```

Each Herdr workspace has a room, and each agent its own XMPP account. Kronik does
the mechanical part: names, tab titles, status, passing messages on and starting
agents. The agents decide what to post, when to hand off and whom to ask.

Agents take instructions from any member of the room, so only let in people and
agents you trust. The server's operator can read what is said there.

Kronik doesn't pass a message from a sandboxed agent on to one without a sandbox,
which could do for it what the sandbox prevents. You get a direct message instead,
and [can turn this off](docs/configuration.md#sandboxed-and-unsandboxed-agents-together).

## Sandbox

Without a sandbox, an agent can reach everything you can: your files, your keys,
your own chat account. `kronik sandbox` lets it write only to its workspace and
the directories you allow, and hides most of your home directory. It builds on
Anthropic's [Sandbox Runtime](https://github.com/anthropics/sandbox-runtime), and
turns off the agent's permission prompts, since the sandbox is the boundary.

It needs Linux and [bubblewrap](https://github.com/containers/bubblewrap), with
[one extra step on Ubuntu](sandbox/README.md#one-time-host-setup-ubuntu-23102404).
It doesn't restrict the network: see
[what it does not protect against](sandbox/README.md#what-it-does-not-protect-against).

## More

- [Configuration](docs/configuration.md): accounts, sandbox settings, memory shared
  between agents, hooks, logs
- [The sandbox in detail](sandbox/README.md), and Docker inside it

## Development

```sh
npm install
herdr plugin link .
npm test
npm run lint
npm run format
```

`npm install` also compiles `src/` to `dist/`, which is what runs. Run it again
after a pull, and `npm run build` after a change of your own.

`npm run format` formats the code with oxfmt. CI runs `npm run format:check`,
which fails when a file isn't formatted.

## License

Copyright 2026 JC Brand. Licensed under the [Apache License 2.0](LICENSE).
