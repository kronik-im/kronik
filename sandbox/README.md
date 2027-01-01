# Kronik's sandbox

`kronik sandbox` runs Claude Code, Codex, OpenCode or Crush so that only the
workspace, the agent's own state and a private `$TMPDIR` are writable, the rest
of your home is hidden, and the agent's permission prompts are off because the
sandbox is the boundary. There are two backends, which take the same settings
(listed at the top of `agent-sandbox.sh`):

- **`srt`**, the default: [`src/srt`](../src/srt) sets up Anthropic's
  [Sandbox Runtime](https://github.com/anthropics/sandbox-runtime), which runs
  bubblewrap. It's a beta, so Kronik pins the exact version.
- **`bwrap`**: `agent-sandbox.sh` runs bubblewrap itself. It works without
  Kronik too: `sandbox/agent-sandbox.sh claude ~/src/myproj`. It needs a
  usr-merged distro (`/bin`, `/lib` linked into `/usr`).

NixOS and Guix aren't supported.

Choose with `"backend"` in the config's `sandbox` block, or for one launch with
`SANDBOX_BACKEND=bwrap kronik sandbox claude`.

## Where the backends differ

| | `srt` | `bwrap` |
|---|---|---|
| X11, GPU, a browser profile of yours, the session D-Bus (`GUI_X11`, `GUI_GPU`, `GUI_PROFILE`, `GUI_DBUS`) | refused | yes |
| `CLAUDE_CONFIG_DIR` | refused | yes |
| Git hooks of the workspace's repo, and of the repos `RW_DIRS` names | read-only | writable |
| User namespaces inside | only with `gui` or `NESTED_USERNS=1` | always |
| `/tmp` | in memory, gone at the end; `$TMPDIR` is kept on the host | kept on the host |
| Values named in `PASS_ENV`, and `GH_TOKEN` | not in the process list | in the process list |
| System V shared memory and message queues | the host's | its own |

Without user namespaces, Chromium runs only with `--no-sandbox` (Playwright's
default), and rootless containers and a nested `kronik sandbox` don't run.

Under `srt`, suspending Claude takes Ctrl+Z twice; `fg` resumes it.

SRT's network filter isn't used: the agent has the host's network, as below.
Nor are its built-in read-only names (`.bashrc`, `.mcp.json`, `.vscode`): it
holds the missing ones with placeholders, which `git add -A` fails on.

## Docker

Docker's daemon runs as root, so a program that can use its socket is root on
your machine. With `"allow": ["docker"]`, `kronik sandbox` gives an agent a
socket of Kronik's instead, which checks each request and passes on only what
is allowed (`src/docker/policy.ts` has the rules). It needs Docker 26 or later.

An agent can pull and build images, and run, inspect, stop and remove
containers, networks and volumes. `docker compose` works too. But:

- It can only use containers, networks and volumes it made. It doesn't see
  yours, and a compose project of yours that is up needs another name (`-p`).
- It can bind the directories the sandbox has, writable only where the agent can
  write itself. For others, add them to `ref_dirs` or `rw_dirs`. A directory that
  doesn't exist is made there, as Docker does, but as you and not as root.
- Git hooks, and a linked worktree's `.git` file, stay read-only in containers,
  for the checkouts where they are for the agent with `srt`.
- A writable directory that has a read-only one inside, such as an `rw_dirs` entry
  around a `ref_dirs` one, can only be bound read-only. Name narrower ones.
- A bind shows up in `docker inspect` as a volume, `kronik-bind-...`, one for each
  such directory. They stay behind, and removing them leaves the directory as it is.
- A container with a writable bind in or around a git repo only starts through
  Kronik, which checks it first. So its `restart:` policy is left out, with a
  warning, and it doesn't come back by itself after a crash or a reboot. Nor may
  one with a whole repo mount anything where its image has a link (`/var/run`, say).
- Containers don't get `CAP_MKNOD`, so they can't make device files. With a writable
  bind, a container can't be copied into (`docker cp`, or a compose config or secret
  with its content in the file) or be named in `--volumes-from`.
- It can pull and build images, but not replace one you have, so it can't
  refresh your `postgres:17` or build with `--pull`.
- Refused are privileged containers, added capabilities, devices, security
  options, sysctls, the host's network and other namespaces, volumes with
  driver options, networks with a subnet of their own choice, and pruning.
- Builds use the classic builder, not BuildKit, so a Dockerfile that needs
  BuildKit (`RUN --mount`, say) doesn't build. A build can't take over the tag of
  an image the agent didn't build.

Containers keep running when the agent ends. What was refused is in
`~/.local/state/kronik/docker/<account>.log`.

Ownership goes by the agent's account, so a later agent with the same name gets
what the earlier one made. What was made before Kronik had this, or by you or
another agent, belongs to no agent: `docker compose up` fails on such a
project's old containers, networks and volumes. Remove them on the host if their
data can go, or have the agent use another project name (`-p`), which starts
with empty volumes. To keep the data, copy it into the new volume on the host.

When a network's settings change, `docker compose up` can't replace it under
containers with `restart: always` or `on-failure`; run `docker compose down`
first.

What this doesn't prevent:

- A container can leave files of root's in a writable directory, as with Docker
  itself, and programs that run as root for whoever starts them (setuid). The agent
  can't use those from its sandbox, but you can, and so can other accounts on the
  machine that can reach the directory. To find them: `find <dir> -perm /6000`.
- By swapping directories for links at the very moment a container starts, an agent
  may get at git's hooks after all, or at the checkout around its linked worktree.
  It can write that repo's git config anyway, which can name other hooks.
- An agent sees the names of all your images, and can run them. It also sees in
  its lists your containers of an image it put Kronik's label in, but can't use
  them.
- An agent can build an image, or make a volume or network, under a name you
  don't have yet but use later. It can also build over an image you make while
  its build runs, or that you build `FROM` one of its own.
- Its containers can publish any port, on all interfaces, and on Docker's default
  bridge they can reach yours and spoof their traffic. Networks of your own keep
  yours apart.
- Someone who can write the parent of the agent's directory, such as another
  agent, can put something else in its place. A container that Docker itself
  restarts, or that starts at that very moment, would then bind that, writable if
  the bind was. So don't give one workspace a directory around another's. For
  a linked worktree Kronik prevents this, unless something in the checkout around it is
  read-only for the agent.
- By swapping directories for links while it asks for a bind, an agent can find
  out whether a path outside its directories exists, but not read it.
- A build that asks for another platform than an image you have is for makes
  Docker pull that image again, which moves its tag.
- An agent can leave a stopped container that joins a network you later make
  under the name of one it removed, once Docker itself restarts.

`ALLOW_DOCKER=1` for `agent-sandbox.sh` or `dist/srt/launch.js` run without
Kronik still mounts the daemon's own socket.

## What it does NOT protect against

- **Network exfiltration.** Agents need their model providers, so the network is
  left on and authentication is inside the sandbox. Malicious code could still
  upload your workspace. bwrap is a filesystem/process boundary, not data-loss
  prevention. To close this, run offline-capable steps with `--unshare-net`, or
  put an allow-listing egress proxy in front. That's a bigger project not
  included here.
- **Local services that let any program in.** Sharing the network also shares
  localhost and abstract sockets. The X server (Xwayland too) listens on an
  abstract socket, whatever `ALLOW_GUI` says. It normally asks for a cookie,
  which the sandbox doesn't have, but some Xorg sessions let in every program of
  your user. An agent could then read your keystrokes and type into your windows.
  To check, run `xhost` on the host: a line `SI:localuser:<you>` or `LOCAL:`, or
  "access control disabled", means X is open. `xhost -si:localuser:$USER`,
  `xhost -local:` and `xhost -` close these until the next login.
- **Kernel exploits.** A namespace sandbox is weaker than a VM. Good for "don't
  let it wreck my home dir"; not a containment guarantee for hostile code.
- **What you run later from files the agent can write.** In the workspace:
  build scripts, git config (which can name other hooks), the git hooks of
  submodules and of repos below a writable directory, `.envrc`, `.claude/settings.json`. In the agent's
  own state: the configs of OpenCode and Crush, and Claude's memory.

  The sandbox has a `~/.claude` of its own, in memory, with parts of yours in
  it. What Claude writes for you to keep, such as `projects` and
  `history.jsonl`, is writable. Everything else there (settings, hooks, skills,
  plugins, `CLAUDE.md` and so on) is read-only, so change it outside the
  sandbox, and what Claude writes and runs itself, such as `shell-snapshots`,
  isn't there. Anything new an agent puts at the top of `~/.claude` is gone when
  the sandbox ends. If a plugin keeps data in a directory of its own there, add
  that to `rw_dirs`. `~/.claude` itself can't be the workspace.

  A running sandbox keeps the `settings.json` and `CLAUDE.md` it started with
  when a program replaces yours, as Claude does when you change a setting.
  Restart the agent to get the new ones. In the same way, prompts from a running
  sandbox stop reaching your `history.jsonl` once Claude trims it.

  Claude's status files (`sessions`) aren't shared either: Kronik gives each agent
  a directory of its own for them, in its state directory, and reads them there.

  With `bwrap`, Claude and Codex don't start where the agent can write the directory
  that holds this state, such as in a `~/dotfiles` that `~/.claude` links into: it
  could change your settings and hooks there. `srt` protects them there too.

  The sandbox has a `~/.codex` of its own in the same way. Its sessions, memories,
  logs and databases are the sandbox's own too, because any Codex that shares
  them can be sent prompts with `codex queue`. They are in
  `~/.local/state/agent-sandbox/codex`, one set per agent running in a directory,
  and the next agent there gets the set used last, so `codex resume` finds its
  sessions. Sessions from outside the sandbox aren't there. `config.toml` is a
  copy, made again at each launch. Of what Codex saves in it, only which folders
  and hooks you trust is kept.

  Sandboxes share your login through a directory in
  `~/.cache/agent-sandbox/claude-login` or `codex-login`, which is kept the same
  as yours while one runs (`login.mjs`). Logging out on the host logs them out
  too, but logging out in a sandbox doesn't last. Don't run `codex logout` or `/logout` in
  one: it also revokes the login you use outside. This needs `node` on your
  `PATH`.

  The launcher refuses symlinks in place of the configuration of Claude or
  Codex. Use regular files and directories, or set `CLAUDE_SANDBOX_HOME` or
  `CODEX_SANDBOX_HOME` to a directory to use in place of your `~/.claude` or
  `~/.codex`. Several agents can share it. `~/.claude.json` is a copy, one per agent running in a workspace
  directory, in `~/.cache/agent-sandbox/claude-json`. Your MCP servers and login
  are copied in at each launch, and nothing is copied back.
- **Replacing a read-only path inside a writable directory.** When a program
  outside the sandbox removes such a path, or renames it or another over it, the
  mount over it is gone, and a running agent can write what is there now. That
  goes for the directory or file mounted, not for the files in a directory:
  replacing a git hook is fine, replacing `.git/hooks` isn't. These have to be in
  directories that the agent and you both write, so they can't be protected as
  `~/.claude` and `~/.codex` are:
  - the git hooks directory, and the `.git` file of a worktree (`srt` only). Git
    itself doesn't replace either.
  - what you or Kronik mount read-only (`RO_BINDS`), such as Kronik's own
    checkout, when it's inside one of the `rw_dirs`.
  - the program of OpenCode or Crush, when it's inside the agent's own state.

  Restart the agents that were running if you replace one of these.

## One-time host setup (Ubuntu 23.10+/24.04)

Ubuntu ships `kernel.apparmor_restrict_unprivileged_userns=1`, which blocks the
unprivileged user namespaces bwrap needs. `bwrap` here is not setuid, so pick
ONE of these, run from this directory:

**A. Scoped AppArmor profile on a dedicated bwrap copy (recommended: keeps the hardening for everything else):**

```sh
sudo install -m 755 /usr/bin/bwrap /usr/local/bin/agent-bwrap
sudo cp bwrap.apparmor /etc/apparmor.d/agent-sandbox
sudo apparmor_parser -r /etc/apparmor.d/agent-sandbox
sudo cp agent-bwrap.apt-hook /etc/apt/apt.conf.d/80agent-bwrap
```

The profile, `agent-sandbox`, grants user namespaces to
`/usr/local/bin/agent-bwrap` only. Both backends run `agent-bwrap` when
it's on PATH and falls back to `bwrap` otherwise (`BWRAP_BIN=path` overrides
both). The apt hook copies `/usr/bin/bwrap` again after every dpkg run, so the
copy gets bubblewrap's security updates. Deleting `agent-bwrap` turns the hook
off.

Why a copy and not `/usr/bin/bwrap` itself: other packages may already have a
profile there. Ubuntu's `bwrap-userns-restrict` (umu-launcher installs it as
`/etc/apparmor.d/bwrap-userns-restrict-umu`, and Steam's runtime relies on it)
is also named `bwrap` and attaches to `/usr/bin/bwrap`. It lets bwrap create
user namespaces but strips capabilities from everything bwrap starts. Under it
most of the sandbox works, but Chromium can't build its own sandbox and aborts
with `The SUID sandbox helper binary was found, but is not configured
correctly`, which the DevTools MCP reports as `Target closed`. Only one profile
can own a path, so the agent sandbox gets its own binary and leaves that one
alone.

Three rules for the copy:

- **A real file, not a link.** AppArmor matches the resolved path, so a symlink
  runs under `/usr/bin/bwrap`'s profile. apt replaces files rather than
  rewriting them, which splits a hardlink at the next upgrade.
- **Root-owned, not writable by you.** Anything running as you could otherwise
  replace it with a binary that inherits the profile. `install -m 755` as root
  gives you that.
- **Not a security boundary of its own.** Any local program can run
  `agent-bwrap` and get capabilities in a nested user namespace, the kernel
  attack surface Ubuntu's restriction exists to shrink. What the copy buys is
  that Steam, umu and Flatpak keep the stricter rules, and nothing fights over
  `/usr/bin/bwrap`.

To check which profile is in force, run `cat /proc/self/attr/current` inside
the sandbox. `agent-sandbox (unconfined)` is this one, and
`bwrap//&unpriv_bwrap` means the sandbox is running on `/usr/bin/bwrap` under
Ubuntu's restrictive profile (usually because `agent-bwrap` isn't on PATH).

**B. Disable the restriction globally (simplest, weakens a system-wide hardening):**

```sh
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
# persist:
echo 'kernel.apparmor_restrict_unprivileged_userns=0' | sudo tee /etc/sysctl.d/60-userns.conf
```

**C. Make bwrap setuid (avoids user namespaces entirely):**

```sh
sudo chmod u+s /usr/bin/bwrap
```

With C, don't install `agent-bwrap`: both backends would prefer the copy, which
isn't setuid.

Verify any of them worked (the lib symlinks matter: without them the dynamic
loader is missing and exec fails with a misleading "No such file or directory"):

```sh
bwrap --unshare-user --ro-bind /usr /usr \
  --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --proc /proc /bin/true && echo OK
```
