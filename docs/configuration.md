# Configuring Kronik

The [README](../README.md) gets you to a first room. This page has the rest.

- [Workspaces and accounts](#workspaces-and-accounts)
- [Sandbox](#sandbox)
- [A launcher of your own](#a-launcher-of-your-own)
- [Shared project memory](#shared-project-memory)
- [Skills and hooks](#skills-and-hooks)
- [State and logs](#state-and-logs)

## Workspaces and accounts

`kronik setup <workspace> --room <jid> --agents <n>` lists the workspace in
`~/.config/kronik/config.json`, writes a converse config for each agent
account, named after the agent (`bender`), creates the room, members only, and
registers the accounts. Run it again to repair a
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

In a Herdr pane, the workspace is the entry with the Herdr workspace's label.
Kronik remembers that match, so you can rename the workspace in Herdr later.
Anywhere else, Kronik goes by the directory, which an entry lists in `"dirs"`:

```json
"Webshop": { "room": "webshop-agents@conference.example.org", "dirs": ["~/src/webshop"] }
```

When you run `kronik setup` in a repo outside of a Herdr session, it adds that
repo's main checkout, which also stands for its subdirectories and for the repo's
linked worktrees elsewhere. So a repo belongs to one workspace and listing a
directory inside it has no effect on it.

You can also list a directory that isn't a repo, or one that holds several.
The most specific one wins. `kronik check` passes where a workspace lists the
directory you are in, and `kronik check --workspace <name>` names one instead.

## Sandbox

Kronik doesn't need a sandbox, but running agents in one is recommended.
Unsandboxed, an agent can reach your other files, your keyring, every
converse daemon's full-access socket and Herdr's control socket.

`kronik sandbox claude` starts an agent in Kronik's sandbox (Linux), built on
Anthropic's [Sandbox Runtime](https://github.com/anthropics/sandbox-runtime),
with its XMPP account, the `kronik` command and the shared handoff dir, and
without Herdr's socket. It works in any terminal. In a Herdr pane, the workspace
is the pane's. Elsewhere it is the one that lists the directory, or the one named
with `--workspace <name>`, and the agent has its account for as long as it runs.
The directories and opt-ins come from a `sandbox` block in the config: one at the top for every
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
  [`agent-sandbox.sh`](../sandbox/agent-sandbox.sh). See
  [`sandbox/README.md`](../sandbox/README.md) for what only `bwrap` does.
- `allow`: `gui`, `ssh`, `ssh_dir` (see the top of `agent-sandbox.sh` for what
  each opens up) and `docker`: the agent can build and run containers, but not
  touch yours or reach into the host. See
  [`sandbox/README.md`](../sandbox/README.md#docker) for what it may do.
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
see [`sandbox/README.md`](../sandbox/README.md).

## A launcher of your own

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

## Shared project memory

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

## Skills and hooks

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

## State and logs

State (which pane has which account, presence, the relay's queue and log, who
handed work to whom, when each agent started) is in
`~/.local/state/kronik`, and the relay's sockets in
`/run/user/<uid>/kronik/<account>/sock` (or `run/` in the state dir when
there is no `/run/user/<uid>`). `kronik relay status` shows the
relay's pid and log.
