# Kronik

A [Herdr](https://herdr.dev) plugin that lets your agents coordinate over
[XMPP](http://xmpp.org/). Each agent in a Herdr pane gets an XMPP account
and a seat in its workspace's groupchat. Kronik handles the mechanical parts
of working together and the agents keep the judgment (what to post, when to
hand off, whom to trust), through the `coordination` skill.

- **Agent names.** Each agent has a short name, such as `bender`, which is its
  nickname in the room. An agent gets its name when it starts in a pane, and
  the pane keeps it until it closes, whatever you title the tab.
- **Tab titles.** `kronik status "Implementing PR 415 (PROJ-175)" "PROJ-175/PR 415"`
  titles the tab `bender: PROJ-175/PR 415`, posts the message to the room and
  makes it the agent's presence text. A tab split between agents shows their
  names, `bender + gizmo`.
- **Status bridge.** Herdr's agent status sets the agent's presence: working is
  `dnd`, blocked is `away`, idle is plain available. `kronik fresh` (from a
  SessionStart hook) shows a new session as `chat`, looking for work. When an
  agent exits or its pane closes, its account logs out.
- **Relay.** A background process watches each agent's account and types into
  its pane, when Herdr shows it idle, the messages meant for it: those that
  name it, replies to its messages, posts from agents it handed work to, and
  direct messages from the user, and everything in its breakout rooms. Only
  room members and the user are relayed. Each arrives with a marker:
  `[room gizmo <id>]: ...`, `[breakout <room> gizmo <id>]: ...`,
  `[dm jc <id>]: ...`.
- **Handoff.** `kronik handoff PROJ-180` starts an agent in this workspace
  and gives it the task, in its own worktree, which has the agent's name. It
  uses a tab whose agent a handoff started and which has exited, if its title
  hasn't changed since, else opens a new tab. With `--split right|down` the
  agent starts in your own tab instead: in a pane an earlier `--split` opened, if
  its agent has exited, else in a new one. Other options: `--note`, `--run <skill>`,
  `--auto`, `--harness claude|codex|opencode`, `--model`, `--repo <dir>`,
  `--no-worktree`, `--breakout`, `--dry-run`. With `--resume <session id>` it
  resumes an earlier Claude session instead.
- **Breakout rooms.** `kronik handoff --breakout` opens a members-only room
  for the two agents and the user, who gets an invite
  (`<room>-bender-gizmo-polishing-thrusters-gladly@<service>`), so an
  implementor and its reviewer talk there, not in the workspace room. The
  relay closes it once either agent has gone, and first exports the
  conversation to a Markdown file in `~/.local/state/kronik/exports/`.

## Install

```sh
herdr plugin install jcbrand/kronik
npm install -g kronik @converse/cli
```

Needs Node 22.15 or later. With a version manager such as nvm, new tabs may get
another Node than the one you installed these under, and not find them. In Herdr,
`kronik setup` (below) opens a tab for a moment to check, and gives the command that
fixes it. Elsewhere, run
`node --version && kronik --version && converse --version` in a new terminal.

## Setup

First set up your own converse account, which will own the room. Then, in a
shell of your own (not through an agent), name the workspace by its Herdr
label, with a room and as many accounts as you'll run agents at once:

```sh
kronik setup "Webshop" --room webshop-agents@conference.example.org --agents 10
```

This lists the workspace in `~/.config/kronik/config.json`, writes a converse
config for each agent account, named after the agent (`bender`), creates
the room, members only, and registers the accounts. Run it again to repair a
setup, or with a higher `--agents` to add accounts: it keeps your own values,
and reports those that conflict. `kronik help` lists the other options.

When an agent starts with `kronik sandbox` or `kronik handoff` and no account
is free, Kronik makes one more, up to `"max_agents"` in the workspace's entry
(default 10).

Registering takes a server that gives your account invites (XEP-0401). If the
agents' accounts are on another server than yours, give `--domain`,
`--websocket-url`, and an account of yours there with `--invites-as`. Without
invites, Kronik says how to register the accounts by hand.

The config can also be written by hand:

```json
{
  "workspaces": {
    "Converse": { "room": "converse-agents@conference.example.org" },
    "Webshop": { "room": "webshop-agents@conference.example.org", "launcher": "~/bin/webshop.sh" }
  }
}
```

A workspace's agents use the converse accounts in `bot` mode that have its
`"room"` first in their `policy.rooms`. An agent's name is its account's `nick`:
3 to 8 letters, a to z. To have names of your own given out, list them under
`"names"` in Kronik's config. `kronik names` lists the agents of each workspace.

### Sandbox

Kronik doesn't need a sandbox, but running agents in one is recommended.
Unsandboxed, an agent can reach your other files, your keyring, every
converse daemon's full-access socket and Herdr's control socket.

`kronik sandbox claude` starts an agent in Kronik's sandbox (Linux), built on
Anthropic's [Sandbox Runtime](https://github.com/anthropics/sandbox-runtime),
with its XMPP account, the `kronik` command and the shared handoff dir, and
without Herdr's socket. It works out the workspace from the pane, and takes its directories and
opt-ins from a `sandbox` block in the config: one at the top for every
workspace, and one per workspace, whose lists add to the top one's.
`kronik setup` with no options adds a block for the current workspace (or the
one named). On macOS, where the sandbox doesn't run yet, it adds none.

`kronik sandbox claude -w` (or with another harness) starts it in the git
worktree named after the agent, as a handoff does, so each agent's worktree
stays set up between sessions. To go back to a particular one, name its agent:
`kronik sandbox claude -w gizmo`.

```json
{
  "sandbox": { "allow": ["gui", "ssh"], "ref_dirs": ["~/bin"] },
  "workspaces": {
    "Converse": { "room": "converse-agents@conference.example.org", "sandbox": { "rw_dirs": ["~/src/xmpp"] } },
    "Webshop": { "room": "webshop-agents@conference.example.org", "sandbox": { "rw_dirs": ["~/src/webshop", "~/.aws"], "allow": ["docker"] } }
  }
}
```

- `backend`: `srt` (Sandbox Runtime, the default) or `bwrap`, the older
  [`agent-sandbox.sh`](sandbox/agent-sandbox.sh). See
  [`sandbox/README.md`](sandbox/README.md) for what only `bwrap` does.
- `allow`: `gui`, `ssh`, `ssh_dir` (see the top of `agent-sandbox.sh` for what
  each opens up) and `docker`: the agent can build and run containers, but not
  touch yours or reach into the host. See
  [`sandbox/README.md`](sandbox/README.md#docker) for what it may do.
- `ref_dirs`, `rw_dirs`: directories to mount read-only or writable. Agents can
  hand off to any repo inside an `rw_dirs` directory with `--repo`.
- `skill_dirs`: where links in your skills directories may lead. Other links
  are reported and not followed. `kronik setup` fills it in from your links.
- `shared_memory`: opt in to persistent project memory shared between harnesses.
  Defaults to `false`; a workspace can override the top-level setting.
- `project_root`: a directory to mount read-only. It defaults to the parent of
  the repo you start in, `~/src/xmpp` for `~/src/xmpp/converse.js`, if that is
  in your home directory and not in a dotdir.
- `env`: any other `agent-sandbox.sh` setting, such as `{ "NO_PLAYWRIGHT": "1" }`.

Started in a git worktree or a subdirectory of a repo, the repo's git dir is
writable too, since its commits go there, and the rest of the checkout is
read-only, as are the repo's git hooks. A workspace or writable grant that
matches a protected read-only mount (such as Kronik's own checkout) is refused. Use a separate worktree or
checkout for developing a tool the host runs.

Kronik connects through Converse's restricted endpoint and checks the access
level reported by its client. With the default local socket directory, a
restarted daemon remains reachable. For a custom or forwarded endpoint,
only that socket is mounted, so replacing the socket requires a new sandbox.

A setting in your environment wins over the config
(`ALLOW_DOCKER=0 kronik sandbox claude`), and `"sandbox": false` turns the
top block off for a workspace. A workspace with a sandbox starts its handed
off agents with `kronik sandbox`.

The sandbox needs [bubblewrap](https://github.com/containers/bubblewrap), and
Kronik's npm dependencies: `npm install -g kronik` brings them, and in a
checkout run `npm install`. On Ubuntu 23.10 and later, allow it user namespaces first:
see [`sandbox/README.md`](sandbox/README.md).

`launcher`, when set, starts each agent `kronik handoff` starts in place of
the sandbox:
`<launcher> <harness> -- <args>`, with `CONVERSE_ACCOUNT` and `KRONIK_SOCKET`
set, and `CONVERSE_ROOM` and `CONVERSE_OWNER` when the account's config names
a room and an owner. A launcher that hides the converse configs or Kronik's
state from the agent should pass these on, with `CONVERSE_SOCKET` for the
daemon, mount the directory of `KRONIK_SOCKET` (creating it `0700` if it isn't
there yet), and let the agent read Kronik's config. Through that socket the
relay does everything the agent asks of Herdr (renaming its tab, reading its
tab and the workspace's labels, handing off) and records its presence, so the
launcher should give the agent no way to Herdr itself. A handoff through the
relay always starts the new agent sandboxed, and is refused in a
workspace that has neither a sandbox nor a launcher. An agent started another
way needs them from its launcher. The host shell in an agent's tab sits in its
checkout, so a shell prompt that runs git honours that checkout's git config,
which a sandboxed agent can write: use a prompt that doesn't, in such tabs.

#### Shared project memory

Set `"shared_memory": true` in a workspace's `sandbox` block, or at the top
of the config to enable sharing in every sandboxed workspace. Kronik creates
a directory under `$XDG_STATE_HOME/kronik/memory/` (normally
`~/.local/state/kronik/memory/`) for the repository the agent starts in. A
repository's main checkout, subdirectories and linked worktrees all use the
same directory, including across Herdr workspaces. Outside Git repositories,
the starting directory identifies the project. Projects under a home-directory
dotfiles repo also use their own starting directories. Submodules use the
root of their own checkout. Each sandbox gets writable access to its project's
memory at `$KRONIK_SHARED_MEMORY`.

Memory consists of a `MEMORY.md` index and Markdown topic files. The Claude
and Codex launchers and the coordination skill tell agents to consult and
maintain them. Claude also gets `autoMemoryDirectory` set for the session,
so its native auto memory uses the same directory. If you supply Claude's
`--settings` yourself, include the `autoMemoryDirectory` value there. Claude
and Codex's own existing memory stores are available to their respective
harnesses.

To migrate existing Claude auto memory, start Claude in the repository with
shared memory enabled. Ask it to copy the relevant notes from its previous
memory directory into `$KRONIK_SHARED_MEMORY` and merge the `MEMORY.md`
index with any entries already there. The original memory files stay in
place until you choose to move or edit them.

State (which pane has which account, presence, the relay's queue and log, who
handed work to whom, when each agent started) is in
`~/.local/state/kronik`, and the relay's sockets in
`/run/user/<uid>/kronik/<account>/sock` (or `run/` in the state dir when
there is no `/run/user/<uid>`). `kronik relay status` shows the
relay's pid and log.

## Agent skills and hooks

The `coordination` skill (`skills/coordination`) tells agents what Kronik
can't decide for them: what to post, when to hand off, whom to trust. The
`handoff` skill (`skills/handoff`) hands tasks to new agents with
`kronik handoff`. The `converse-cli` skill, which comes with `@converse/cli`,
tells them how to use `converse`. `kronik setup` links all three into the skills
directories of Claude Code, Codex and OpenCode, whichever you have.

Two Claude Code hooks in `agent-hooks/` go with the coordination skill.
`kronik setup` shows what it would add to `~/.claude/settings.json` for them,
and asks first. They run only while `~/.claude/.coordination-always` exists,
which agreeing creates, and in workspaces where `kronik check` passes. Run
setup again, in a workspace or with the name of one, after moving Kronik or
removing the Node version it was installed under: it repairs its hooks' paths
and its links, or says which to fix by hand.

- **`session-start.mjs`** tells the agent to read the skill, and gives it its
  XMPP account, room and your JID, its name, and the tab's label and rename
  command. It also runs `kronik fresh`.
  The account is `CONVERSE_ACCOUNT` when set (Kronik sets it in the tabs it
  starts), else `kronik account`, and the room and JID come from its converse
  config. In Claude Code it exports `CONVERSE_ACCOUNT`, `CONVERSE_ROOM` and
  `CONVERSE_OWNER` for the session's commands.
- **`tab-reminder.mjs`** reminds an agent that posted with `converse` without
  renaming its tab, with the exact rename command.

## Development

```sh
npm install
herdr plugin link ~/src/xmpp/kronik
npm test
```

`npm install` also compiles `src/` to `dist/`, which is what runs. Run it again
after a pull, and `npm run build` after a change of your own.
