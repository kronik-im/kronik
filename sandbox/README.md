# agent-sandbox

`agent-sandbox.sh` runs Claude Code, Codex, OpenCode or Crush in a
[bubblewrap](https://github.com/containers/bubblewrap) sandbox: only the
workspace, the agent's own state and a private `/tmp` are writable, the rest
of your home is hidden, and the agent's permission prompts are off because the
sandbox is the boundary. `kronik sandbox` runs it, with what coordination needs
added. It works on its own too:

```sh
sandbox/agent-sandbox.sh claude ~/src/myproj
```

The top of the script lists its settings (`PROJECT_ROOT`, `REF_DIRS`,
`RW_DIRS`, `ALLOW_SSH`, `ALLOW_GUI` and the rest).

It needs bash, bwrap and a usr-merged distro (`/bin`, `/lib` linked into
`/usr`). NixOS and Guix aren't supported.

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
  build scripts, git hooks and config, `.claude/settings.json`. In the agent's
  own state: the configs of Codex, OpenCode and Crush, and Claude's memory.

  Claude's settings, hooks, skills, plugins, agents, commands, workflows, rules,
  output styles and `CLAUDE.md` are read-only in the sandbox, and so is what its
  settings run from `~/.claude`, so change those outside it. The launcher
  refuses symlinks at protected paths in this shared state. Use regular files
  and directories or set `CLAUDE_SANDBOX_HOME` to a separate state directory.
  The dirs with scripts that Claude
  writes and runs itself, such as `shell-snapshots`, are the sandbox's own and
  gone when it ends. Its `~/.claude.json` is a copy, one
  per agent running in a workspace directory, in
  `~/.cache/agent-sandbox/claude-json`. Your MCP servers and login are copied
  in at each launch, and nothing is copied back. An empty directory holds the
  name `~/.claude/.config.json`, which Claude would use instead if an agent
  made it.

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
`/usr/local/bin/agent-bwrap` only. `agent-sandbox.sh` runs `agent-bwrap` when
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

With C, don't install `agent-bwrap`: the script would prefer the copy, which
isn't setuid.

Verify any of them worked (the lib symlinks matter: without them the dynamic
loader is missing and exec fails with a misleading "No such file or directory"):

```sh
bwrap --unshare-user --ro-bind /usr /usr \
  --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --proc /proc /bin/true && echo OK
```
