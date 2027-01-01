#!/usr/bin/env bash
# agent-sandbox.sh — run a coding agent inside a bubblewrap (bwrap) sandbox.
#
# The point: inside the sandbox only your chosen workspace and the selected
# agent's own state are writable. The rest of your home (~/.ssh, ~/.aws,
# browser data, other projects) and the whole system are hidden or read-only.
# The outer sandbox can therefore replace each agent's permission prompts.
#
# WHAT THIS PROTECTS
#   * Filesystem: everything outside the workspace is read-only or invisible.
#   * Processes:  separate PID/IPC/UTS/cgroup namespaces; can't see or signal
#                 your other processes.
#
# WHAT THIS DOES NOT PROTECT (read before trusting it)
#   * Network exfiltration. Coding agents need their model providers, so the
#     network is left ON and authentication lives inside the sandbox. A malicious
#     command could still POST your workspace files somewhere. bwrap is a
#     filesystem/process boundary, NOT a data-loss-prevention boundary. To close
#     that gap you'd add --unshare-net plus an allow-listing proxy (see README).
#   * Local services that let any program in. Sharing the network shares
#     localhost and abstract sockets. The X server listens on one, also without
#     ALLOW_GUI, and where `xhost` lists your user or "LOCAL:" it takes the
#     agent for one of your programs. See README for how to check.
#   * Kernel exploits. A namespace sandbox is weaker than a VM. Fine for
#     "don't let it rm -rf my home"; not a hostile-code containment guarantee.
#   * Things the host runs later from what the agent can write: a checkout's git
#     hooks and config, and the agent's own state. The settings, hooks, skills
#     and plugins of Claude and Codex are read-only inside, but the configs of
#     OpenCode and Crush are writable. See README.
#
# USAGE
#   ./agent-sandbox.sh AGENT [workspace-dir] [--] [agent args...]
#   ./agent-sandbox.sh claude
#   ./agent-sandbox.sh codex ~/src/myproj -- --model gpt-5.6
#   ./agent-sandbox.sh codex resume --last   # agent subcommands pass through
#   ./agent-sandbox.sh opencode ~/src/myproj
#   ./agent-sandbox.sh crush ~/src/myproj
#
#   # let an agent in one repo READ sibling repos under a shared parent:
#   PROJECT_ROOT=~/src ./agent-sandbox.sh codex ~/src/myproj
#   # or name specific read-only reference repos:
#   REF_DIRS="$HOME/src/specs" ./agent-sandbox.sh opencode ~/src/myproj
#
# ENV OVERRIDES
#   *_SANDBOX_*           Agent-specific state overrides. See README for the
#                         Claude, Codex, OpenCode, and Crush variables.
#   CLAUDE_SANDBOX_SESSIONS=dir
#                         where Claude writes its status (busy, idle, waiting),
#                         for a program outside to read. Give each sandbox its
#                         own. Without it, the status stays in the sandbox.
#   BWRAP_BIN=path        the bwrap binary to run. Default: agent-bwrap if it is
#                         on PATH, else bwrap. agent-bwrap is a root-owned copy
#                         of bwrap that the repo's AppArmor profile attaches to,
#                         so the sandbox gets its own profile without touching
#                         the one other software uses for /usr/bin/bwrap (README:
#                         "One-time host setup").
#   NESTED_USERNS=1       srt backend only (src/srt): let programs in the sandbox
#                         make user namespaces. Here they always can.
#   NO_SKIP=1             keep the selected agent's permission prompts enabled.
#   PASS_ENV="A B"        explicitly pass named environment variables through
#                         --clearenv (values are visible in the host process list).
#                         Provider keys (ANTHROPIC_API_KEY, OPENAI_API_KEY) too:
#                         the script says when one is set but not passed.
#   SANDBOX_CACHE_HOME=p  shared cache root (default ~/.cache/agent-sandbox).
#   TMPDIR=path            parent for a unique, private host directory that is
#                         mounted as /tmp (default /tmp). A noexec filesystem
#                         falls back to $SANDBOX_CACHE_HOME/tmp, then tmpfs.
#   PROJECT_ROOT=dir      read-only-bind this whole dir so every sub-repo is
#                         READABLE, while the workspace stays writable on top.
#                         Read-only, so safe across parallel instances.
#   REF_DIRS="d1 d2"      space-separated read-only reference dirs (absolute
#                         paths or $HOME/...; agent can read, never write).
#   RW_DIRS="d1 d2"       space-separated additional WRITABLE dirs. Don't aim
#                         two concurrent instances at the same writable dir.
#                         REF_DIRS and RW_DIRS with a line break in them are
#                         split at those only, for dirs with spaces: RW_DIRS=$'/a b\n'
#   SANDBOX_WORKTREE=name start the agent in the workspace's git worktree
#                         .claude/worktrees/<name>, made in the sandbox if it
#                         isn't there. The workspace must be a main checkout.
#   RO_BINDS="p1:p2"      colon-separated files or dirs to mount read-only at
#                         their own path, without pointing the agent at them as
#                         REF_DIRS does: sockets' dirs, a tool's code. An exact
#                         conflict with the workspace or RW_DIRS is rejected.
#   EXTRA_PATH="d1:d2"    colon-separated dirs to put first on the sandbox PATH,
#                         for toolchains outside /usr and ~/.local/bin (cargo,
#                         go, bun). Mount them too, with RO_BINDS.
#   SKILL_DIRS="d1:d2"    colon-separated dirs that links in the agent's skills
#                         dir may lead to, besides the harnesses' own skills
#                         dirs. Their targets are mounted read-only; a link to
#                         anywhere else is reported and left dangling, since an
#                         agent may have made it. Give real paths, not links.
#   SANDBOX_NOTE_EXTRA=t  text added to the end of the note the agent is given.
#   NODE_BIN=path         node binary to put on PATH (default: the workspace
#                         .nvmrc version under ~/.nvm, else the launching
#                         shell's active node). NO_NODE=1 disables this.
#   NO_PLAYWRIGHT=1       don't bind ~/.cache/ms-playwright (browsers) into the
#                         sandbox. Bound read-only by default so browser tests
#                         (Vitest browser mode, Playwright) can find the binary.
#   NO_VENV_TOOLS=1       don't follow ~/.local/bin symlinks into the virtualenv
#                         behind them. Those venvs are bound read-only by
#                         default, or a tool installed with `uv tool install`
#                         or pipx (claude-code-log, aider) sits on the sandbox
#                         PATH with a dangling shim and reports "not found".
#   ALLOW_GUI=1           bind the host display socket in so a real browser
#                         window can be OPENED from inside the sandbox (headed
#                         Playwright, brave/chrome, any GUI app). Wayland by
#                         default. See GUI BROWSERS below. ALLOW_GUI=0 turns
#                         it off even when a setting that implies it is on.
#   GUI_X11=1             implies ALLOW_GUI, but uses the X server ($DISPLAY,
#                         usually Xwayland) instead of the Wayland socket. More
#                         compatible, much leakier: X11 clients are not isolated
#                         from each other.
#   GUI_GPU=1             implies ALLOW_GUI, and adds /dev/dri plus a read-only
#                         /sys (mesa needs it to identify the card) for hardware
#                         GL. Without it Chromium renders in software.
#   GUI_PROFILE=path      Chromium user-data-dir to bind in WRITABLE so the
#                         browser opens an EXISTING, logged-in profile instead of
#                         a blank one. Wrappers on PATH point the browser at it.
#                         SECURITY: the agent can then use (and wreck) those
#                         sessions. See GUI BROWSERS below.
#   GUI_PROFILE_NAME=n    which profile inside that dir ("Default", "Profile 3");
#                         passed as --profile-directory.
#   GUI_PROFILE_COPY=1    bind a refreshed COPY of GUI_PROFILE instead of the
#                         real thing, so the agent can't corrupt it and the host
#                         browser can stay open. GUI_PROFILE_COPY_DIR=path moves
#                         the copy (default $SANDBOX_CACHE_HOME/browser-profile).
#   GUI_DBUS=1            bind the session D-Bus socket so keyring-encrypted
#                         cookies/passwords in that profile can be decrypted.
#                         SECURITY: that bus also exposes every OTHER secret in
#                         your keyring and the rest of your desktop session.
#   GUI_BIN_DIR=path      where the browser wrappers are assembled (default:
#                         $SANDBOX_CACHE_HOME/gui-bin).
#   NPM_GLOBAL_DIR=path   writable npm global prefix so `npm link` / `npm i -g`
#                         work (default: one per workspace dir, in
#                         $SANDBOX_CACHE_HOME/npm). Persistent, so links survive
#                         between runs. What is in its bin dir runs in every
#                         sandbox that has it, so don't share one between
#                         sandboxes with different opt-ins, and don't `npm i -g`
#                         the same thing from two instances at once.
#                         NO_NPM_GLOBAL=1 disables it.
#   ALLOW_DOCKER=1        bind the host docker socket in so the agent can run
#                         `docker`/`docker compose` itself (e.g. spin up a
#                         test stack). SECURITY: the docker socket
#                         is root-equivalent on the HOST — an agent that can
#                         talk to the daemon can start a container that mounts
#                         host / and do anything, so this LARGELY DEFEATS the
#                         sandbox. Off by default; use only for trusted local
#                         testing. Prefer starting the stack on the host and
#                         letting the sandbox reach it over localhost (README).
#                         `kronik sandbox` never sets this: its agents get a
#                         socket that checks each request (README, "Docker").
#   DOCKER_SOCK=path      which host socket ALLOW_DOCKER binds (default: first
#                         of /var/run/docker.sock, /run/docker.sock).
#   NO_GPG_FORWARD=1      don't forward the host gpg-agent even when git is set to
#                         sign commits. Sandboxed commits then fail to sign (turn
#                         signing off per-repo if you don't need it). See below.
#   GPG_FORWARD=1         force gpg-agent forwarding on even when commit.gpgsign
#                         is unset (e.g. you sign ad hoc with `git commit -S`)
#                         or set only in the repo's own config.
#   ALLOW_SSH=1           give the agent the two credentials needed to push a
#                         branch and open a PR: the host ssh-agent (forwarded, so
#                         the private key never enters the sandbox) and gh's API
#                         token (which DOES enter it and can be exfiltrated).
#                         OFF by default; see SSH AND GITHUB PRs below.
#                         ALLOW_SSH=0 turns ALLOW_SSH_DIR off too.
#   ALLOW_SSH_DIR=1       implies ALLOW_SSH, but binds your REAL ~/.ssh read-only
#                         instead of forwarding the agent. SECURITY: the agent
#                         can then read your PRIVATE keys and upload them. Only
#                         for setups forwarding can't cover (~/.ssh/config).
#   SSH_KNOWN_HOSTS=all   with ALLOW_SSH: copy the whole known_hosts in, not just
#                         the entries for this workspace's remotes (+ github.com).
#   NO_GH_AUTH=1          with ALLOW_SSH: forward ssh but withhold gh's token, so
#                         the agent can push while you open the PR yourself.
#
#   NO_HERDR_HINT=1       don't tag the bwrap process with HERDR_AGENT=<agent>.
#                         The tag is how Herdr (and similar multiplexers) still
#                         recognise the agent when the binary this script execs
#                         isn't named after it, as Claude's (named after its
#                         version) is not. See AGENT MULTIPLEXERS below.
#   ALLOW_HERDR=1         bind Herdr's control socket and pass HERDR_ENV and the
#                         pane/tab/workspace ids in, so the agent can drive its
#                         own Herdr pane. OFF by default. SECURITY: the socket
#                         starts processes on the HOST, so this is a way out of
#                         the sandbox. See AGENT MULTIPLEXERS below.
#
# SIGNED COMMITS
#   If your git signs commits (commit.gpgsign / tag.gpgsign true), the sandbox
#   can't sign by default: ~/.gnupg isn't mounted and no gpg-agent runs inside,
#   so `git commit` dies with "No agent running". This script forwards the host
#   gpg-agent instead: it copies only your PUBLIC keyring into a throwaway
#   GNUPGHOME and binds the agent's RESTRICTED socket (S.gpg-agent.extra) in. The
#   private key never enters the sandbox and can't be exported through that
#   socket; the sandbox can only ask the host agent to sign/decrypt while the
#   socket is live and the passphrase is cached (pinentry, if needed, prompts on
#   the HOST). On automatically when your own git config asks for signing; for a
#   repo's, which an agent can write, set GPG_FORWARD=1. OpenPGP (gpg) only.
#
# AGENT MULTIPLEXERS (Herdr)
#   Herdr names the agent in a pane from that pane's foreground process group,
#   and it does see through bwrap: the sandboxed agent stays in the group and in
#   the host's /proc, separate PID namespace and all. What it can't see through
#   is Claude's native launcher. ~/.local/bin/claude is a symlink to a file named
#   after the version, this script execs the resolved path, and the process is
#   therefore called "2.1.263". The pane then shows no agent, no working/blocked
#   state, and nothing in `herdr agent list`.
#   Herdr documents an environment hint for wrapper commands, so the script
#   exports HERDR_AGENT=<agent> onto the bwrap process (NO_HERDR_HINT=1 opts
#   out) and Herdr reads it back out of that process's environment. State
#   detection needs nothing further: it scrapes the pane's screen, which the
#   sandbox doesn't hide.
#   What stays off is Claude's Herdr integration hook, which reports the session
#   id over Herdr's control socket. That socket is deliberately not mounted: it
#   starts processes on the HOST, so an agent that reaches it is out of the
#   sandbox. The only loss is that Herdr can't tie the pane to a session file,
#   and that the agent can't rename its tab or otherwise drive Herdr.
#   ALLOW_HERDR=1 opens that up when you accept the trade: it binds just the
#   socket file and passes HERDR_ENV, HERDR_SOCKET_PATH and the pane, tab and
#   workspace ids through --clearenv.
#
# GUI BROWSERS  (opt-in: ALLOW_GUI=1)
#   By default the sandbox gets no display or X cookie, so anything that wants a
#   window ("brave-browser", headed Playwright, an Electron app) dies with
#   "Missing X server or $DISPLAY". ALLOW_GUI=1 binds the host's display socket
#   in and a browser started inside the sandbox opens a real window on your
#   screen, while staying inside the filesystem/process boundary. That is a tighter setup than
#   driving a browser running on the HOST (see README): the sandboxed browser's
#   profile lives in the throwaway home, so it carries none of your logins and is
#   discarded on exit. Chrome's own zygote sandbox nests fine inside bwrap, so
#   --no-sandbox is not needed.
#   Wayland is the default because Wayland clients cannot read each other's
#   input, windows or screen contents. GUI_X11=1 switches to the X server,
#   which every toolkit supports but where any client can keylog, read the
#   clipboard of and screenshot every other X11 client. In Wayland mode no X
#   socket is bound (the X server's abstract one stays in reach, see above), so
#   the sandbox sets XDG_SESSION_TYPE=wayland, which is what makes Chromium
#   (135+) and Electron select Wayland by themselves; an older browser that
#   still defaults to X11 needs --ozone-platform=wayland passed to it.
#   By default the browser starts on a blank profile in the throwaway home, so
#   every site asks for a login and a captcha. GUI_PROFILE=path binds an existing
#   user-data-dir in writable and points the browser at it, which trades that
#   away: the agent can then act as you on every site the profile is signed into,
#   and (unless GUI_PROFILE_COPY=1) damage the profile itself. Chromium also
#   refuses a profile another instance holds open, so close the host browser or
#   copy. If the profile stays logged out despite being bound, its secrets are
#   keyring-encrypted and need GUI_DBUS=1, which is a much bigger hole than the
#   display itself: prefer a dedicated profile whose logins you don't mind the
#   agent holding.
#
# SSH AND GITHUB PRs  (opt-in: ALLOW_SSH=1)
#   Opening a PR from inside the sandbox needs two credentials: ssh auth to push
#   the branch (remotes are usually git@github.com:...) and a GitHub API token
#   for `gh pr create`. Both are off by default, because a sandbox holding your
#   git credentials is a meaningfully weaker sandbox; ALLOW_SSH=1 turns them on
#   for runs where you want the agent to land a PR itself.
#   For ssh the script forwards the host ssh-agent instead of mounting ~/.ssh:
#   the agent protocol only signs challenges, so the private key never enters
#   the sandbox and can't be read or exfiltrated from it. ~/.ssh inside is a
#   throwaway dir holding PUBLIC material only (the known_hosts entries this
#   workspace needs, plus *.pub). Caveat: while the sandbox runs it
#   can authenticate as you to anything those keys open, not just GitHub; add
#   your key with `ssh-add -c` on the host if you want to confirm each use.
#   The GitHub token is different: it lives INSIDE the sandbox and can be
#   exfiltrated, so prefer a fine-grained PAT in GH_TOKEN over the full-access
#   `gh auth login` token. See ALLOW_SSH / ALLOW_SSH_DIR / NO_GH_AUTH above.
set -euo pipefail

# --- config ----------------------------------------------------------------
usage() {
  cat <<'EOF'
Usage: agent-sandbox.sh <claude|codex|opencode|crush> [workspace-dir] [--] [agent args...]

Examples:
  agent-sandbox.sh claude
  agent-sandbox.sh codex ~/src/project -- --model gpt-5.6
  agent-sandbox.sh codex resume --last
  agent-sandbox.sh opencode ~/src/project -- --model anthropic/claude-opus-4-6
  agent-sandbox.sh crush ~/src/project

The workspace defaults to the current directory. The first argument is read as
the workspace only when it looks like a path or names an existing directory, so
an agent subcommand such as `resume` reaches the agent instead.
EOF
}

[[ $# -gt 0 ]] || { usage >&2; exit 2; }
[[ "$1" != -h && "$1" != --help ]] || { usage; exit 0; }
AGENT_NAME="$1"; shift
case "$AGENT_NAME" in
  claude|codex|opencode|crush) ;;
  *) echo "unsupported agent: $AGENT_NAME" >&2; usage >&2; exit 2 ;;
esac

# The first argument after the agent is the workspace only when it is spelled
# like a path (it contains a slash, or is `.` / `..`) or names an existing
# directory. Anything else is a word the agent itself owns, such as the
# subcommand in `agent-sandbox.sh codex resume`, and is passed through with the
# rest. All remaining arguments reach the selected agent unchanged.
WORKSPACE="$PWD"
if [[ $# -gt 0 && "$1" != -* ]]; then
  case "$1" in
    */*|.|..) WORKSPACE="$1"; shift ;;
    *) if [[ -d "$1" ]]; then WORKSPACE="$1"; shift; fi ;;
  esac
fi
[[ "${1:-}" == "--" ]] && shift
WORKSPACE="$(realpath "$WORKSPACE")"
[[ -d "$WORKSPACE" ]] || { echo "workspace not found: $WORKSPACE" >&2; exit 1; }
# SANDBOX_PINNED, which `kronik sandbox` sets: the workspace, and directories
# inferred from it, one a line. Each must be at that very path, with no link on
# the way: another agent may be able to swap one for a link while this starts.
check_pinned() {
  local p
  [[ -n "${SANDBOX_PINNED:-}" ]] || return 0
  [[ "$WORKSPACE" == "${SANDBOX_PINNED%%$'\n'*}" ]] || { echo "the workspace has moved: it is $WORKSPACE now" >&2; exit 1; }
  while IFS= read -r p; do
    [[ "$(realpath "$p")" == "$p" ]] || { echo "$p has moved since this agent was to start there" >&2; exit 1; }
  done <<< "$SANDBOX_PINNED"
}
# unmoved GIVEN REAL: fail if a pinned path led elsewhere when it was resolved.
unmoved() {
  [[ "$1" == "$2" || $'\n'"${SANDBOX_PINNED:-}"$'\n' != *$'\n'"$1"$'\n'* ]] || { echo "$1 has moved: it leads to $2 now" >&2; exit 1; }
}
check_pinned

# No mount, read-only or writable, may be / or $HOME or a parent of it: that
# would put the whole home back in.
_home_real="$(realpath "$HOME")"
too_broad() { [[ "$1" == / || "$1" == "$_home_real" || "$_home_real" == "$1"/* ]]; }
# Names what is kept for this workspace dir in the cache.
dir_key() { printf '%s-%s' "$(basename "$1")" "$(printf '%s' "$1" | sha256sum | cut -c1-12)"; }
WORKSPACE_KEY="$(dir_key "$WORKSPACE")"
! too_broad "$WORKSPACE" || { echo "workspace is too broad: $WORKSPACE; start in a project's directory" >&2; exit 1; }

AGENT_COMMAND="$(command -v "$AGENT_NAME" 2>/dev/null || true)"
[[ -n "$AGENT_COMMAND" ]] || { echo "$AGENT_NAME is not installed or not on PATH" >&2; exit 127; }
AGENT_BIN="$(realpath "$AGENT_COMMAND")"
AGENT_BIN_DIR="$(dirname "$AGENT_BIN")"
# An npm package loads code from all over the node_modules it's in: Codex's
# launcher, its native binary from a package beside it.
[[ "$AGENT_BIN" != */node_modules/* ]] || AGENT_BIN_DIR="${AGENT_BIN%%/node_modules/*}/node_modules"
! too_broad "$AGENT_BIN_DIR" || { echo "$AGENT_NAME is in $AGENT_BIN_DIR, which is too broad to mount; move it to a directory of its own" >&2; exit 1; }
BWRAP_COMMAND="${BWRAP_BIN:-$(command -v agent-bwrap 2>/dev/null || command -v bwrap 2>/dev/null || true)}"
[[ -n "$BWRAP_COMMAND" ]] || { echo "bwrap is not installed or not on PATH" >&2; exit 127; }
BWRAP_COMMAND="$(realpath "$BWRAP_COMMAND")"
SANDBOX_CACHE_HOME="${SANDBOX_CACHE_HOME:-$HOME/.cache/agent-sandbox}"

# Give each launch its own host-visible temporary directory when the backing
# filesystem supports execution. Bind mounts inherit `noexec`, which would break
# compilers and test runners that execute helpers from /tmp, so verify the real
# behavior before choosing the mount. Failed candidates are removed immediately.
SANDBOX_TMP_DIR=""
SANDBOX_TMP_ERROR=""
create_executable_sandbox_tmp() {
  local parent="$1" probe
  if [[ ! -d "$parent" ]]; then
    SANDBOX_TMP_ERROR="temporary directory parent is unavailable: $parent"
    return 1
  fi

  parent="$(realpath "$parent")"
  SANDBOX_TMP_DIR="$(mktemp -d "$parent/agent-sandbox-${AGENT_NAME}.XXXXXXXX")" || {
    SANDBOX_TMP_ERROR="cannot create a private temporary directory under $parent"
    SANDBOX_TMP_DIR=""
    return 1
  }
  probe="$SANDBOX_TMP_DIR/.exec-probe"
  if printf '#!/bin/sh\nexit 0\n' > "$probe" && chmod 700 "$probe" && "$probe" >/dev/null 2>&1; then
    rm -f -- "$probe"
    return 0
  fi

  rm -f -- "$probe"
  rmdir -- "$SANDBOX_TMP_DIR" 2>/dev/null || true
  SANDBOX_TMP_ERROR="$parent does not allow execution"
  SANDBOX_TMP_DIR=""
  return 1
}

SANDBOX_TMP_REQUESTED_PARENT="${TMPDIR:-/tmp}"
if ! create_executable_sandbox_tmp "$SANDBOX_TMP_REQUESTED_PARENT"; then
  primary_tmp_error="$SANDBOX_TMP_ERROR"
  SANDBOX_TMP_FALLBACK_PARENT="$SANDBOX_CACHE_HOME/tmp"
  echo "WARNING: $primary_tmp_error; trying $SANDBOX_TMP_FALLBACK_PARENT" >&2
  if ! mkdir -p "$SANDBOX_TMP_FALLBACK_PARENT" ||
     ! create_executable_sandbox_tmp "$SANDBOX_TMP_FALLBACK_PARENT"; then
    SANDBOX_TMP_DIR=""
  fi
fi

# The same directory is also bound at its own host path (see "host tmp path"
# below) and TMPDIR points there, so mktemp, tempfile and agent scratchpads hand
# out paths the operator can open on the host as-is.
tmp_env=()
if [[ -n "$SANDBOX_TMP_DIR" ]]; then
  sandbox_tmp_mount=( --bind "$SANDBOX_TMP_DIR" /tmp )
  tmp_env=( --setenv TMPDIR "$SANDBOX_TMP_DIR" --setenv SANDBOX_HOST_TMP "$SANDBOX_TMP_DIR" )
  tmp_note=" /tmp is private to this launch and persists after this session; use it for scratch or handoff files. On the host it is $SANDBOX_TMP_DIR, which is also mounted at that same path here and set as TMPDIR. The human operator cannot open sandbox /tmp paths, so whenever you show them a temporary file, give its $SANDBOX_TMP_DIR/... path (for example /tmp/foo/bar is $SANDBOX_TMP_DIR/foo/bar), or create it under \$TMPDIR in the first place."
  echo "Sandbox /tmp is available on the host at: $SANDBOX_TMP_DIR" >&2
else
  sandbox_tmp_mount=( --tmpfs /tmp )
  tmp_note=" /tmp is a private in-memory filesystem and is discarded after this session."
  echo "WARNING: no executable host-backed temporary directory is available; using an in-memory /tmp" >&2
fi

# --- mounts ----------------------------------------------------------------
# Order matters: read-only parents are bound BEFORE the writable workspace, so a
# workspace nested inside a read-only PROJECT_ROOT still ends up writable.
binds=(
  # read-only system
  --ro-bind /usr /usr
  --ro-bind /etc /etc
  --symlink usr/bin   /bin
  --symlink usr/lib   /lib
  --symlink usr/lib64 /lib64
  --symlink usr/sbin  /sbin
  # pseudo filesystems
  --proc /proc
  --dev  /dev
  "${sandbox_tmp_mount[@]}"
)

extra_dirs=()   # extra roots advertised when the selected agent supports it

# Every dir asked for is mounted at its real path. One given through a symlink
# is also linked from the path it was given as, at the end of the mounts.
declare -A _link_to=()
note_link() {
  local given real
  given="$(realpath -ms "$1")"; real="$(realpath -m "$1")"
  [[ "$given" == "$real" ]] || _link_to[$given]="$real"
}

# Read-only reference access (see ENV OVERRIDES): sibling repos or a whole parent
# tree the agent may READ but never modify. Read-only mounts never race, so they
# are safe to share across parallel instances.
if [[ -n "${PROJECT_ROOT:-}" ]]; then
  note_link "$PROJECT_ROOT"
  given="$PROJECT_ROOT"
  PROJECT_ROOT="$(realpath "$PROJECT_ROOT")"
  unmoved "$given" "$PROJECT_ROOT"
  [[ -d "$PROJECT_ROOT" ]] || { echo "PROJECT_ROOT not found: $PROJECT_ROOT" >&2; exit 1; }
  ! too_broad "$PROJECT_ROOT" || { echo "PROJECT_ROOT is too broad: $PROJECT_ROOT" >&2; exit 1; }
  binds+=( --ro-bind "$PROJECT_ROOT" "$PROJECT_ROOT" ); extra_dirs+=( "$PROJECT_ROOT" )
fi

# Node via nvm. The sandbox PATH is minimal and non-login, so nvm's node isn't on
# it: `node` falls back to the system one (often too old — e.g. Vitest 4 needs
# Node 20+). Resolve a node bin dir on the HOST and prepend it to the in-sandbox
# PATH. Priority: $NODE_BIN > the workspace .nvmrc version > the node active in
# the shell that launched this script. Set NO_NODE=1 to skip. (~/.nvm is
# bound below, so the chosen version's files are present.) Mounted before the
# writable dirs, so it never covers one.
NODE_BIN_DIR=""
# The bin dir of the node that runs as $1, which may be a version manager's shim
# (Volta, asdf, mise) with the real one elsewhere, so node itself says. Asked in
# $HOME: in the workspace a shim would act on files an agent can write.
node_dir_of() {
  local exe
  if ! exe="$(cd "$HOME" && timeout 10 "$1" -p process.execPath 2>/dev/null)"; then
    echo "note: $1 doesn't run in your home directory, so the sandbox uses the system's node; set NODE_BIN to the one you want." >&2
    return 0
  fi
  [[ "$exe" == /* && -x "$exe" ]] || exe="$1"
  dirname "$(realpath "$exe")"
}
if [[ "${NO_NODE:-0}" != 1 ]]; then
  if [[ -n "${NODE_BIN:-}" && -x "$NODE_BIN" ]]; then
    NODE_BIN_DIR="$(node_dir_of "$(realpath -s "$NODE_BIN")")"
  elif [[ -f "$WORKSPACE/.nvmrc" && -d "$HOME/.nvm/versions/node" ]]; then
    want="$(tr -d ' \t\r\n' < "$WORKSPACE/.nvmrc")"; want="v${want#v}"   # normalize to vX.Y.Z
    # Anything but a version (an alias such as lts/*, or a path) is left to the
    # fallback below.
    if [[ ! "$want" =~ ^v[0-9]+(\.[0-9]+)*$ ]]; then :
    elif [[ -x "$HOME/.nvm/versions/node/$want/bin/node" ]]; then
      NODE_BIN_DIR="$HOME/.nvm/versions/node/$want/bin"
    else   # exact build not installed: newest one sharing the requested major
      major="${want#v}"; major="${major%%.*}"
      cand="$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | grep -E "^v${major}\." | sort -V | tail -1 || true)"
      [[ -n "$cand" && -x "$HOME/.nvm/versions/node/$cand/bin/node" ]] && NODE_BIN_DIR="$HOME/.nvm/versions/node/$cand/bin"
    fi
  fi
  if [[ -z "$NODE_BIN_DIR" ]]; then   # last resort: whatever node the launching shell has
    hn="$(command -v node 2>/dev/null || true)"
    [[ -z "$hn" ]] || NODE_BIN_DIR="$(node_dir_of "$(realpath -s "$hn")")"
    [[ "$NODE_BIN_DIR" != /usr/bin ]] || NODE_BIN_DIR=""
  fi
  # Ensure the chosen install is mounted (nvm and /usr already are). Its root
  # only when that holds nothing else: for a node in ~/bin or ~/.local/bin, the
  # bin dir and npm's own code.
  if [[ -n "$NODE_BIN_DIR" ]]; then
    node_root="$(dirname "$NODE_BIN_DIR")"
    case "$node_root" in
      "$HOME/.nvm"/*|/usr|/usr/*) ;;
      *)
        if [[ -d "$node_root/include/node" && "$node_root" != "$_home_real/.local" ]] && ! too_broad "$node_root"; then
          binds+=( --ro-bind "$node_root" "$node_root" )
        elif too_broad "$NODE_BIN_DIR"; then
          echo "note: node is in $NODE_BIN_DIR, which is too broad to mount; the sandbox uses the system one." >&2
          NODE_BIN_DIR=""
        else
          binds+=( --ro-bind "$NODE_BIN_DIR" "$NODE_BIN_DIR" )
          [[ ! -d "$node_root/lib/node_modules" ]] || binds+=( --ro-bind "$node_root/lib/node_modules" "$node_root/lib/node_modules" )
        fi
        ;;
    esac
  fi
fi

# Every other dir asked for, read-only (REF_DIRS, and RO_BINDS, which the agent
# isn't pointed at) or writable (the workspace and RW_DIRS; don't point two
# concurrent instances at the same writable dir). One may sit inside another,
# and each keeps the mode it asked for: they are mounted outermost first, and a
# workspace can override a reference mount, but an exact RO_BINDS grant is
# protected. Reject a conflicting writable grant instead of silently choosing.
# writable_dirs records every path bound writable at its own host path, so later
# read-only binds (skill symlink targets) never shadow part of them.
split_dirs() {
  _dirs=()
  if [[ "$1" == *$'\n'* ]]; then
    local d
    while IFS= read -r d; do [[ -z "$d" ]] || _dirs+=( "$d" ); done <<< "$1"
  else
    read -r -a _dirs <<< "$1"
  fi
}
declare -A _mode _protected_binds
split_dirs "${REF_DIRS:-}"
for d in "${_dirs[@]}"; do
  note_link "$d"
  d="$(realpath "$d")"; [[ -d "$d" ]] || { echo "REF_DIRS entry not found: $d" >&2; exit 1; }
  ! too_broad "$d" || { echo "REF_DIRS entry is too broad: $d" >&2; exit 1; }
  _mode[$d]=--ro-bind; extra_dirs+=( "$d" )
done
IFS=: read -r -a _ro_binds <<< "${RO_BINDS:-}"
for p in "${_ro_binds[@]}"; do
  [[ -n "$p" ]] || continue
  note_link "$p"
  given="$p"
  p="$(realpath "$p")"; [[ -e "$p" ]] || { echo "RO_BINDS entry not found: $p" >&2; exit 1; }
  unmoved "$given" "$p"
  ! too_broad "$p" || { echo "RO_BINDS entry is too broad: $p" >&2; exit 1; }
  _mode[$p]=--ro-bind
  _protected_binds[$p]=1
done
[[ -z "${_protected_binds[$WORKSPACE]:-}" ]] || { echo "workspace conflicts with a protected RO_BINDS entry: $WORKSPACE" >&2; exit 1; }
_mode[$WORKSPACE]=--bind
split_dirs "${RW_DIRS:-}"
for d in "${_dirs[@]}"; do
  note_link "$d"
  given="$d"
  d="$(realpath "$d")"; [[ -d "$d" ]] || { echo "RW_DIRS entry not found: $d" >&2; exit 1; }
  unmoved "$given" "$d"
  ! too_broad "$d" || { echo "RW_DIRS entry is too broad: $d" >&2; exit 1; }
  [[ -z "${_protected_binds[$d]:-}" ]] || { echo "RW_DIRS conflicts with a protected RO_BINDS entry: $d" >&2; exit 1; }
  _mode[$d]=--bind; extra_dirs+=( "$d" )
done
# The agent's own program, when it's in one of these.
for d in "${!_mode[@]}"; do
  [[ "$AGENT_BIN_DIR" != "$d"/* ]] || { : "${_mode[$AGENT_BIN_DIR]:=--ro-bind}"; break; }
done
# A read-only mount can't be renamed, but a writable dir around it could, and
# another put in its place, which the host would then use. So the dirs between
# are mounts of their own, which can't be renamed either.
for p in "${!_mode[@]}"; do
  [[ "${_mode[$p]}" == --ro-bind ]] || continue
  _between=(); d="$(dirname "$p")"
  while [[ "$d" != / && -z "${_mode[$d]:-}" ]]; do _between+=( "$d" ); d="$(dirname "$d")"; done
  [[ "${_mode[$d]:-}" == --bind ]] || continue
  for d in "${_between[@]}"; do _mode[$d]=--bind; done
done
# Where in binds these start, for bind_ro_around.
_dirs_at=${#binds[@]}
writable_dirs=()
readable_dirs=( ${PROJECT_ROOT:+"$PROJECT_ROOT"} )
# A dir's path is shorter than that of anything inside it.
while IFS= read -r -d '' p; do
  p="${p#* }"
  binds+=( "${_mode[$p]}" "$p" "$p" )
  if [[ "${_mode[$p]}" == --bind ]]; then writable_dirs+=( "$p" ); else readable_dirs+=( "$p" ); fi
done < <(for p in "${!_mode[@]}"; do printf '%d %s\0' "${#p}" "$p"; done | sort -z -n)

# Mount a dir read-only, but under the dirs above when one of the writable ones
# lies inside it: mounted on top, it would make the workspace, say, read-only.
bind_ro_around() {
  local dir="$1" source="${2:-$1}" w
  for w in "${writable_dirs[@]}"; do
    [[ "$w" == "$dir"/* ]] || continue
    binds=( "${binds[@]:0:_dirs_at}" --ro-bind "$source" "$dir" "${binds[@]:_dirs_at}" )
    return
  done
  binds+=( --ro-bind "$source" "$dir" )
}

# The sandbox is common; each adapter contributes only its persistent state,
# executable, environment, and launch arguments.
agent_env=()
agent_default_args=()
agent_directory_args=()
skill_roots=()
at_or_under() {
  local p="$1" root; shift
  for root in "$@"; do [[ "$p" == "$root" || "$p" == "$root"/* ]] && return 0; done
  return 1
}
_skill_dirs=()
for d in "$HOME" "$_home_real"; do
  _skill_dirs+=( "$d"/{.claude,.codex,.agents,.config/opencode,.config/crush}/skills )
done
IFS=: read -r -a _skill_given <<< "${SKILL_DIRS:-}"
for d in "${_skill_given[@]}"; do
  [[ -n "$d" ]] || continue
  d="$(realpath -ms "$d")"
  ! too_broad "$d" || { echo "SKILL_DIRS entry is too broad: $d" >&2; exit 1; }
  _skill_dirs+=( "$d" )
done
skill_target_allowed() {
  at_or_under "$1" "${_skill_dirs[@]}" "${writable_dirs[@]}" "${readable_dirs[@]}"
}

declare -A _state_dirs=()
bind_state_dir() {
  local source_dir="$1" destination_dir="$2"
  source_dir="$(realpath -m "$source_dir")"
  ! too_broad "$source_dir" || { echo "agent state is too broad: $source_dir" >&2; exit 1; }
  [[ -z "${_protected_binds[$source_dir]:-}" ]] || { echo "agent state conflicts with a protected RO_BINDS entry: $source_dir" >&2; exit 1; }
  if [[ ! -d "$source_dir" ]]; then
    mkdir -p "$source_dir" || { echo "cannot create $AGENT_NAME state directory: $source_dir" >&2; exit 1; }
  fi
  binds+=( --bind "$source_dir" "$destination_dir" )
  _state_dirs[$destination_dir]=1
  [[ "$source_dir" != "$destination_dir" ]] || writable_dirs+=( "$source_dir" )
}

# Codex, OpenCode, and Crush also read the cross-agent ~/.agents/skills tree,
# and OpenCode Claude's. It lives outside every agent's state directory, so it
# needs its own read-only mount or the agent never sees the skill links the scan
# below resolves.
add_shared_skill_root() {
  local shared="${1:-$HOME/.agents/skills}" target
  [[ -d "$shared" ]] || return 0
  target="$(realpath "$shared")"
  if ! skill_target_allowed "$target"; then
    echo "WARNING: shared skills root $shared points outside the allowed skill directories and isn't mounted. Authorize its target in SKILL_DIRS if you trust it." >&2
    return 0
  fi
  bind_ro_around "$shared" "$target"
  skill_roots+=( "$shared" )
}

# The sandbox has a ~/.claude or ~/.codex of its own, in memory, with entries of
# the host's mounted in it. Sharing the directory, with read-only mounts over
# what the user's next Claude would run or obey, isn't enough: a program on the
# host that replaces such a file, as Claude does with settings.json, takes the
# mount away, and the agent could add a hook there and so have a way out. In a
# directory of the sandbox's own, a mount stays. An entry is read-only unless
# it's named here, so what a later version keeps there is too. claudeEntry and
# codexEntry in src/srt/harness.ts say the same, which a test checks, and Entry
# there says what each kind means.
# What Claude writes, for the host to keep:
CLAUDE_DIRS=( agent-memory backups cache debug downloads file-history ide paste-cache plans projects state statsig tasks teams telemetry todos uploads )
claude_entry() {
  [[ " ${CLAUDE_DIRS[*]} " != *" $1 "* ]] || { REPLY=dir; return; }
  case "$1" in
    history.jsonl) REPLY=file ;;
    .credentials.json) REPLY=login ;;
    # What it replaces, which a mount doesn't let it, and the host can do without.
    .last-cleanup|.last-update-result.json|gh-pr-status-cache.json|mcp-needs-auth-cache.json|stats-cache.json) REPLY=copied ;;
    # What it both writes and runs without asking (the scripts sourced before
    # each Bash command, its stand-in for rm, the program Chrome starts), its
    # background service, locks, files on their way to replacing another, and the
    # status of the user's own sessions: the sandbox starts without.
    sessions|shell-snapshots|session-env|rm-guard|jobs|chrome|daemon|daemon.lock|daemon.log|daemon.status.json|*.lock|*.lock.owner|*.tmp|*.tmp.*) REPLY=private ;;
    # What the user configures, which an agent of before may have made a link.
    settings.json|settings.local.json|daemon.json|CLAUDE.md|hooks|skills|plugins|agents|commands|rules|output-styles|workflows|local|scripts|bin|*.sh|*.bash|*.py|*.js|*.mjs|*.cjs|*.ts) REPLY=config ;;
    *) REPLY=other ;;
  esac
}

# Warn of what the settings' commands (hooks, the status line, key helpers) run
# from where the agent writes.
claude_check_commands() {
  local state_dir="$1" inside="$2" word top
  local -A seen=()
  while IFS= read -r word; do
    case "$word" in
      '~/'*) word="$HOME/${word#'~/'}" ;;
      '$HOME/'*) word="$HOME/${word#'$HOME/'}" ;;
      '${HOME}/'*) word="$HOME/${word#'${HOME}/'}" ;;
      '$CLAUDE_CONFIG_DIR/'*) word="$inside/${word#'$CLAUDE_CONFIG_DIR/'}" ;;
      '${CLAUDE_CONFIG_DIR}/'*) word="$inside/${word#'${CLAUDE_CONFIG_DIR}/'}" ;;
    esac
    word="$(realpath -ms "$word")"
    case "$word" in
      "$inside"/*) top="${word#"$inside"/}" ;;
      "$state_dir"/*) top="${word#"$state_dir"/}" ;;
      *) continue ;;
    esac
    top="${top%%/*}"
    [[ -z "${seen[$top]:-}" ]] || continue
    seen[$top]=1
    claude_entry "$top"
    [[ "$REPLY" != dir ]] || echo "WARNING: Claude's settings run something in $inside/$top, which Claude writes to, so a sandboxed agent can change it. Move it to $inside/hooks." >&2
  done < <(cat "$state_dir"/settings.json "$state_dir"/settings.local.json 2>/dev/null \
    | grep -oE '"(command|[A-Za-z]+Helper|awsAuthRefresh|awsCredentialExport|gcpAuthRefresh)"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"|"args"[[:space:]]*:[[:space:]]*\[[^]]*\]' \
    | grep -oE '(~|\$HOME|\$\{HOME\}|\$CLAUDE_CONFIG_DIR|\$\{CLAUDE_CONFIG_DIR\})?/[^][:space:]"'"'"'\\;|&()<>]*' || true)
}

# The sandbox's own .claude.json, kept between launches and brought up to date
# with the host's (see claude-json.mjs). Claude rewrites the file all the time
# and starts the MCP servers in it, so the agent can't have the host's,
# read-only or writable. Agents running at once in one workspace dir would write
# over each other's, so each takes the first copy that is free. The lock is on a
# descriptor the agent inherits, so it is let go when the agent ends.
# bind_claude_json <host's file> <where it goes inside>...
bind_claude_json() {
  local host="$1" inside dir="$SANDBOX_CACHE_HOME/claude-json" base copy n=1 lock rc script _
  mkdir -p "$dir"; chmod 700 "$dir"
  dir="$(realpath "$dir")"; host="$(realpath -ms "$host")"
  base="$dir/$WORKSPACE_KEY"
  copy="$base.json"
  if command -v flock >/dev/null 2>&1; then
    while :; do
      [[ -e "$copy.lock" ]] || ( umask 077; : >> "$copy.lock" )
      exec {lock}>> "$copy.lock"   # NFS locks only what is open for writing
      rc=0; flock -n -E 75 "$lock" || rc=$?
      [[ "$rc" != 0 ]] || break
      exec {lock}>&-
      if [[ "$rc" != 75 ]]; then
        echo "note: $copy.lock can't be locked, so agents running at once in this workspace share Claude's .claude.json and may lose what it remembers there." >&2
        break
      fi
      n=$((n + 1)); copy="$base-$n.json"
    done
  fi
  # A new one starts with what the first remembers, the folders trusted there
  # above all. Its agent may be halfway through writing it, hence the tries.
  # Node runs in $HOME, as in node_dir_of.
  if [[ "$copy" != "$base.json" && ! -e "$copy" && -f "$base.json" && ! -L "$base.json" ]]; then
    for _ in 1 2 3 4 5; do
      ( umask 077; cat "$base.json" > "$copy" )
      ( cd "$HOME" && node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$copy" ) 2>/dev/null && break
      rm -f "$copy"; sleep 0.1
    done
  fi
  script="$(dirname "$(realpath "${BASH_SOURCE[0]}")")/claude-json.mjs"
  if ! ( cd "$HOME" && node "$script" "$host" "$copy" "${extra_dirs[@]}" ); then
    echo "note: node doesn't run in your home directory, so Claude's .claude.json in the sandbox is a new copy of yours, and what it remembered there is lost." >&2
    rm -f "$copy"
    ( umask 077; if [[ -f "$host" ]]; then cat "$host"; else echo '{}'; fi > "$copy" )
  fi
  for inside in "${@:2}"; do binds+=( --bind "$copy" "$inside" ); done
}

# private_state <whose> <host's dir> <where it goes inside> <what tells an entry's kind> <setting for another dir>
# Give the sandbox its own state directory, with what it has of the host's (see
# above). The caller names in PRIVATE_DIRS the entries that are writable
# directories, in PRIVATE_FILES the files, each followed by what is in a new one,
# and in PRIVATE_SKIP those it sees to itself. Sets PRIVATE_STATE.
PRIVATE_STATE="" PRIVATE_INSIDE="" PRIVATE_DIRS=() PRIVATE_FILES=() PRIVATE_SKIP=()
private_state() {
  local who="$1" state_dir="$2" inside="$3" entry="$4" setting="$5" name path fd p i
  mkdir -p "$state_dir" || { echo "cannot create $AGENT_NAME state directory: $state_dir" >&2; exit 1; }
  state_dir="$(realpath "$state_dir")"
  ! too_broad "$state_dir" || { echo "agent state is too broad: $state_dir" >&2; exit 1; }
  [[ -z "${_protected_binds[$state_dir]:-}" ]] || { echo "agent state conflicts with a protected RO_BINDS entry: $state_dir" >&2; exit 1; }
  [[ "$state_dir" != "$WORKSPACE" ]] || { echo "the workspace can't be $state_dir, $who's own state, which the sandbox has only parts of. Start in a directory inside one of its own, such as $state_dir/skills/mine" >&2; exit 1; }
  [[ "${_mode[$state_dir]:-}" != --bind ]] || echo "WARNING: $state_dir can't be made writable as a whole, so what an agent adds at its top is gone when it ends. Name the directories inside it instead." >&2
  # A mount at $inside protects nothing at another path to the same directory,
  # nor when the agent can rename a directory on the way to it.
  for p in "${!_mode[@]}"; do
    [[ "${_mode[$p]}" == --bind ]] && at_or_under "$state_dir" "$p" || continue
    [[ "$state_dir" != "$inside" || "$(dirname "$state_dir")" != "$p" && "$state_dir" != "$p" ]] || continue
    echo "$who's own state, $state_dir, is in $p, which the agent can write, so it could change your settings and hooks. Start in another directory, or use the srt backend (SANDBOX_BACKEND=srt)." >&2
    exit 1
  done
  binds+=( --perms 0700 --tmpfs "$inside" )
  for name in "${PRIVATE_DIRS[@]}"; do
    [[ -e "$state_dir/$name" || -L "$state_dir/$name" ]] || mkdir -p "$state_dir/$name"
  done
  for ((i = 0; i < ${#PRIVATE_FILES[@]}; i += 2)); do
    path="$state_dir/${PRIVATE_FILES[i]}"
    # Another launch may just make it, and then this fails.
    [[ -e "$path" || -L "$path" ]] || ( umask 077; set -o noclobber; printf '%s' "${PRIVATE_FILES[i + 1]}" > "$path" ) 2>/dev/null ||
      [[ -e "$path" ]] || { echo "can't make $path" >&2; exit 1; }
  done
  for path in "$state_dir"/* "$state_dir"/.[!.]* "$state_dir"/..?*; do
    name="${path##*/}"
    [[ -e "$path" || -L "$path" ]] || continue
    [[ " ${PRIVATE_SKIP[*]} " != *" $name "* ]] || continue
    "$entry" "$name"
    [[ "$REPLY" != private && "$REPLY" != login ]] || continue
    if [[ -L "$path" ]]; then
      if [[ "$REPLY" == config ]]; then
        echo "$path is a symlink and cannot be protected in shared $who state. Use a regular file or directory, or set $setting to separate state." >&2
        exit 1
      fi
      binds+=( --symlink "$(readlink "$path")" "$inside/$name" )
      continue
    fi
    [[ -f "$path" || -d "$path" ]] || continue
    case "$REPLY" in
      dir|file) binds+=( --bind "$path" "$inside/$name" ) ;;
      copied) exec {fd}< "$path"; binds+=( --perms 0600 --file "$fd" "$inside/$name" ) ;;
      *) binds+=( --ro-bind "$path" "$inside/$name" ) ;;
    esac
  done
  # What was asked for in there, such as a workspace (a skill being written,
  # say), is on top again. Not what would make the user's configuration writable.
  while IFS= read -r -d '' p; do
    p="${p#* }"
    if [[ "$p" == "$state_dir"/* ]]; then name="${p#"$state_dir"/}"; else name="${p#"$inside"/}"; fi
    "$entry" "$name"
    [[ "$REPLY" != login ]] || { echo "$p can't be mounted by itself: the sandbox has a copy of $who's login that is kept the same as yours" >&2; exit 1; }
    [[ "$name" != */* && ( "$REPLY" == config || "$REPLY" == skills ) ]] || binds+=( "${_mode[$p]}" "$p" "$inside/$name" )
  done < <(for p in "${!_mode[@]}"; do [[ "$p" != "$inside"/* && "$p" != "$state_dir"/* ]] || printf '%d %s\0' "${#p}" "$p"; done | sort -z -n)
  PRIVATE_STATE="$state_dir" PRIVATE_INSIDE="$inside"
}

# share_login <whose> <the login's file> <pattern of a login> <what the file has without one, or "" for no file>
# Give the sandbox the directory with the login of $PRIVATE_STATE that sandboxes
# share, which a process outside keeps the same as the host's (see login.mjs).
SANDBOX_SCRIPTS="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
SHARED_LOGIN=""
share_login() {
  local who="$1" file="$2" pattern="$3" none="$4" top="$SANDBOX_CACHE_HOME/$AGENT_NAME-login" key d tmp
  key="$(dir_key "$PRIVATE_STATE")"
  mkdir -p "$top"; chmod 700 "$top"
  SHARED_LOGIN="$(realpath "$top")/$key/login"
  if ( cd "$HOME" && node -e '' ) 2>/dev/null; then
    ( cd "$HOME" && node "$SANDBOX_SCRIPTS/login.mjs" "$AGENT_NAME" prepare "$PRIVATE_STATE" "$SHARED_LOGIN" ) || exit 1
  else
    echo "WARNING: node doesn't run in your home directory, so $who's login in the sandbox isn't kept the same as yours, and one of the two may have to log in again." >&2
    # Whatever an agent left there. One that runs can change it as we look, so
    # the file is made where it can't, and moved over what is there by then.
    for d in "${SHARED_LOGIN%/login}" "$SHARED_LOGIN"; do mkdir -p "$d"; chmod 700 "$d"; done
    d="$SHARED_LOGIN/$file"
    # Without a login on the host, the sandboxes keep the one they have.
    if grep -qE "$pattern" "$PRIVATE_STATE/$file" 2>/dev/null || [[ ! -f "$d" || -L "$d" || ! -r "$d" || ! -s "$d" ]]; then
      tmp="$(mktemp "$top/$key.XXXXXX")"
      cat "$PRIVATE_STATE/$file" > "$tmp" 2>/dev/null || printf '%s\n' "$none" > "$tmp"
      [[ -L "$d" || ! -d "$d" ]] || mv -T "$d" "$(mktemp -u "$d.bad-XXXXXX")"
      if [[ -n "$none" || -e "$PRIVATE_STATE/$file" ]]; then mv -fT "$tmp" "$d"; else rm -f "$tmp" "$d"; fi
    fi
  fi
  # Both, so that no agent can put another directory in its place.
  binds+=( --bind "${SHARED_LOGIN%/login}" "${SHARED_LOGIN%/login}" --bind "$SHARED_LOGIN" "$SHARED_LOGIN" )
  # Codex follows it. With Claude, it's for what else reads the file.
  binds+=( --symlink "$SHARED_LOGIN/$file" "$PRIVATE_INSIDE/$file" )
}

# In a session of its own: Herdr looks at what runs in the terminal's, and ctrl+c
# is the agent's. It ends when this process does, which becomes bwrap. It gets
# none of our descriptors: a lock is held for as long as one is open.
keep_login() {
  command -v node >/dev/null 2>&1 && command -v setsid >/dev/null 2>&1 || return 0
  local started
  started="$(sed 's/.*) //' "/proc/$$/stat" | cut -d ' ' -f 20)"
  (
    cd "$HOME" || exit
    for fd in /proc/self/fd/*; do
      fd="${fd##*/}"
      [[ "$fd" -le 2 ]] || exec {fd}>&-
    done
    exec setsid node "$SANDBOX_SCRIPTS/login.mjs" "$AGENT_NAME" bridge "$PRIVATE_STATE" "$SHARED_LOGIN" "$$" "$started"
  ) </dev/null >/dev/null 2>&1 &
}

configure_claude() {
  local state_dir="${CLAUDE_SANDBOX_HOME:-$HOME/.claude}" inside="$HOME/.claude" own_dir=0
  # The user's own place for it keeps its path, which their settings may name.
  # Claude then has its .claude.json in there too.
  if [[ -z "${CLAUDE_SANDBOX_HOME:-}" && -n "${CLAUDE_CONFIG_DIR:-}" ]]; then
    state_dir="$(realpath -ms "$CLAUDE_CONFIG_DIR")"; inside="$state_dir"; own_dir=1
    ! too_broad "$(realpath -m "$state_dir")" || { echo "CLAUDE_CONFIG_DIR is too broad: $state_dir" >&2; exit 1; }
    agent_env+=( --setenv CLAUDE_CONFIG_DIR "$inside" )
  fi
  # The rest of this function sees to these.
  PRIVATE_DIRS=( "${CLAUDE_DIRS[@]}" ) PRIVATE_FILES=( history.jsonl "" ) PRIVATE_SKIP=()
  [[ -d "$state_dir/.config.json" && ! -L "$state_dir/.config.json" ]] || PRIVATE_SKIP+=( .config.json )
  [[ "$own_dir" != 1 ]] || PRIVATE_SKIP+=( .claude.json )
  private_state Claude "$state_dir" "$inside" claude_entry CLAUDE_SANDBOX_HOME
  # Claude names its status file after its pid, which is the same in every
  # sandbox, so in a shared directory they would overwrite each other's.
  if [[ -n "${CLAUDE_SANDBOX_SESSIONS:-}" ]]; then
    [[ -d "$CLAUDE_SANDBOX_SESSIONS" ]] || { echo "Claude's status directory not found: $CLAUDE_SANDBOX_SESSIONS" >&2; exit 1; }
    ! too_broad "$(realpath "$CLAUDE_SANDBOX_SESSIONS")" || { echo "Claude's status directory is too broad: $CLAUDE_SANDBOX_SESSIONS" >&2; exit 1; }
    binds+=( --bind "$CLAUDE_SANDBOX_SESSIONS" "$PRIVATE_INSIDE/sessions" )
  fi
  claude_check_commands "$PRIVATE_STATE" "$inside"
  share_login Claude .credentials.json '"(access|refresh)Token"' '{}'
  agent_env+=( --setenv CLAUDE_SECURESTORAGE_CONFIG_DIR "$SHARED_LOGIN" )
  skill_roots+=( "$state_dir/skills" )
  # Claude takes a .config.json here, its file's old name, over .claude.json.
  local old="$state_dir/.config.json" own also=()
  own="$HOME/.claude.json"; [[ "$own_dir" == 0 ]] || own="$state_dir/.claude.json"
  if [[ -L "$old" ]]; then
    echo "$old is a symlink, which a sandboxed agent could have made or could replace, and Claude uses it instead of $own; remove it, or put the file itself there" >&2; exit 1
  elif [[ -f "$old" ]]; then
    echo "WARNING: Claude uses $old instead of $own. If you didn't make it, an agent may have: check the MCP servers in it, or remove it." >&2
    also=( "$inside/.config.json" )
  fi
  # Also when it is ~/.claude: it's the variable being set that moves the file.
  if [[ "$own_dir" == 1 && -L "$state_dir/.claude.json" ]]; then
    echo "$state_dir/.claude.json is a symlink, which a sandboxed agent could have made; put the file itself there" >&2; exit 1
  fi
  [[ ${#also[@]} -eq 0 ]] || own="$old"
  if [[ "$own_dir" == 1 ]]; then bind_claude_json "$own" "$inside/.claude.json" "${also[@]}"
  else bind_claude_json "$own" "$HOME/.claude.json" "${also[@]}"; fi
}

# --- Codex: what each entry of ~/.codex is, as codexEntry has it. The sandbox's
# own, in the directory take_codex_home gives:
CODEX_OWN_DIRS=( sessions archived_sessions attachments generated_images log memories memories_v2 rollout-images visualizations worktrees )
CODEX_OWN_FILES=( config.toml history.jsonl session_index.jsonl )
# The logins of MCP servers and gateways, with their locks: Codex writes them in place.
CODEX_DIRS=( mcp-oauth-locks secrets )
codex_entry() {
  [[ " ${CODEX_OWN_DIRS[*]} ${CODEX_OWN_FILES[*]} " != *" $1 "* ]] || { REPLY=private; return; }
  [[ " ${CODEX_DIRS[*]} " != *" $1 "* ]] || { REPLY=dir; return; }
  case "$1" in
    .credentials.json) REPLY=file ;;
    auth.json) REPLY=login ;;
    .personality_migration|.sandbox_migration|installation_id|mention_usage.json|models_cache.json|slash_command_usage.json|version.json) REPLY=copied ;;
    skills) REPLY=skills ;;
    # Its databases, sockets, locks and scratch files, of which the sandbox has its own or none.
    *.sqlite|*.sqlite-shm|*.sqlite-wal|*.sqlite-journal|sqlite|db-backups|app-server-control|app-server-daemon|ipc|cache|tmp|.tmp|shell_snapshots|thread-writer-locks|tui-thread-reference-capabilities|.auth-*|*.lock|*.tmp|*.tmp.*) REPLY=private ;;
    *.toml|hooks.json|hooks|AGENTS.md|AGENTS.override.md|agents|rules|prompts|plugins|packages|themes|.env|scripts|bin|*.sh|*.bash|*.py|*.js|*.mjs|*.cjs|*.ts) REPLY=config ;;
    *) REPLY=other ;;
  esac
}

# take_codex_home <dir of the workspace's> <key of where the agent starts> [<codex's arguments>...]
# Sets CODEX_OWN to a home that no other sandbox has: the one with the session
# the arguments name, else the one used last. takeCodexHome in
# src/srt/codex-home.ts does the same, with the same directories and locks, and
# says why. CODEX_LOCK is the descriptor that holds it.
CODEX_OWN="" CODEX_LOCK=""
take_codex_home() {
  local top="$1" base="$1/$2" id="" n next=1 wanted="" there=() a d last started; shift 2
  ( umask 077; mkdir -p "$base" ) || exit 1
  base="$(realpath "$base")"
  for a in "$@"; do
    [[ ! "$a" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || { id="${a,,}"; break; }
  done
  # Last used first: the one with the last session, which `resume --last` is
  # after, and without sessions the one started last.
  while IFS=' ' read -r _ _ n; do
    [[ "$n" =~ ^[0-9]+$ ]] || continue
    there+=( "$n" ); [[ "$n" -lt "$next" ]] || next=$((n + 1))
    # An agent can write there, so no link is followed.
    for d in "$base/$n/sessions" "$base/$n/archived_sessions"; do
      [[ -n "$id" && -z "$wanted" && -d "$d" && ! -L "$d" ]] || continue
      [[ -z "$(find "$d" -type f -name "*$id*" -print -quit 2>/dev/null)" ]] || wanted="$n"
    done
  done < <(for d in "$base"/*/; do
      n="$(basename "$d")"
      [[ "$n" =~ ^[0-9]+$ && ! -L "${d%/}" ]] || continue
      # An agent can have changed the mode of its home.
      chmod 700 "$d" || true
      # Of what can be read: find fails on the rest, which gives a time all the same.
      last="$(find "$d/sessions" -type f -printf '%T@\n' 2>/dev/null | LC_ALL=C awk '$1 > last { last = $1 } END { printf "%.6f", last }' || true)"
      started="$(stat -c %.Y "$base/$n.lock" 2>/dev/null || true)"
      printf '%s %s %s\n' "${last:-0}" "${started:-0}" "$n"
    done | LC_ALL=C sort -k1,1rn -k2,2rn)
  if [[ -n "$wanted" ]]; then
    lock_codex_home "$base/$wanted" || { echo "the Codex session $id belongs to a sandbox that is still running" >&2; exit 1; }
  else
    for n in "${there[@]}"; do ! lock_codex_home "$base/$n" || break; done
    while [[ -z "$CODEX_OWN" ]]; do lock_codex_home "$base/$next" || next=$((next + 1)); done
  fi
  # What Codex can't make through a link.
  for d in "$CODEX_OWN" "${CODEX_OWN_DIRS[@]/#/$CODEX_OWN/}"; do [[ -e "$d" || -L "$d" ]] || mkdir -m 700 "$d"; done
  a=( "$CODEX_OWN/config.toml" )
  for d in "$top"/{*,.[!.]*}/*/config.toml; do [[ ! -f "$d" || "$d" -ef "$CODEX_OWN/config.toml" ]] || a+=( "$d" ); done
  if ( cd "$HOME" && node -e '' ) 2>/dev/null; then
    ( cd "$HOME" && node "$SANDBOX_SCRIPTS/codex-config.mjs" "$PRIVATE_STATE/config.toml" "${a[@]}" ) ||
      { echo "can't bring Codex's $CODEX_OWN/config.toml up to date" >&2; exit 1; }
  else
    echo "note: node doesn't run in your home directory, so Codex's config.toml in the sandbox is a new copy of yours, and it asks again which folders and hooks to trust." >&2
    d="$(mktemp "$CODEX_OWN.config-XXXXXX")"
    grep -vE "^[[:space:]]*[\"']?sqlite_home[\"']?[[:space:]]*=" "$PRIVATE_STATE/config.toml" > "$d" 2>/dev/null || true
    [[ -L "$CODEX_OWN/config.toml" || ! -d "$CODEX_OWN/config.toml" ]] || mv -T "$CODEX_OWN/config.toml" "$(mktemp -u "$CODEX_OWN/config.toml.bad-XXXXXX")"
    mv -fT "$d" "$CODEX_OWN/config.toml"
  fi
}
# Whether the home at $1 is ours now.
lock_codex_home() {
  local fd rc=0
  # Above a home are those of all the others.
  [[ "$1" =~ /[0-9]+$ ]] || { echo "not a directory for Codex's sessions: $1" >&2; exit 1; }
  [[ -e "$1.lock" ]] || ( umask 077; : >> "$1.lock" )
  exec {fd}>> "$1.lock"
  flock -n -E 75 "$fd" || rc=$?
  [[ "$rc" != 0 ]] || { touch "$1.lock"; CODEX_OWN="$1" CODEX_LOCK="$fd"; return 0; }
  exec {fd}>&-
  # Two agents in one would be able to prompt each other.
  [[ "$rc" == 75 ]] || { echo "$1.lock can't be locked, so another agent could get the same Codex sessions. Is flock installed?" >&2; exit 1; }
  return 1
}

configure_codex() {
  local state_dir="${CODEX_SANDBOX_HOME:-${CODEX_HOME:-$HOME/.codex}}" starts="$WORKSPACE" checkout="$WORKSPACE" name
  mkdir -p "$state_dir"; state_dir="$(realpath "$state_dir")"
  for name in config.toml auth.json; do
    [[ ! -L "$state_dir/$name" ]] || { echo "$state_dir/$name is a symlink, which a sandboxed agent could have made. Use a regular file, or set CODEX_SANDBOX_HOME to separate state." >&2; exit 1; }
  done
  # At its own path: Codex knows by that which hooks the user trusts.
  PRIVATE_DIRS=( "${CODEX_DIRS[@]}" ) PRIVATE_FILES=( .credentials.json '{}' ) PRIVATE_SKIP=()
  private_state Codex "$state_dir" "$state_dir" codex_entry CODEX_SANDBOX_HOME
  name="$(realpath -ms "$HOME/.codex")"
  [[ "$state_dir" == "$name" ]] || _link_to["$name"]="$state_dir"
  share_login Codex auth.json . ""
  [[ -z "${SANDBOX_WORKTREE:-}" ]] || starts="$WORKSPACE/.claude/worktrees/$SANDBOX_WORKTREE"
  # Started in a worktree, or with -w from its checkout: the same sessions.
  [[ ! "$WORKSPACE" =~ ^(.+)/\.claude/worktrees/[^/]+$ ]] || checkout="${BASH_REMATCH[1]}"
  take_codex_home "${XDG_STATE_HOME:-$HOME/.local/state}/agent-sandbox/codex/$(dir_key "$state_dir")/$(dir_key "$checkout")" "$(dir_key "$starts")" "$@"
  binds+=( --bind "$CODEX_OWN" "$CODEX_OWN" )
  for name in "${CODEX_OWN_DIRS[@]}" "${CODEX_OWN_FILES[@]}"; do
    # Unless the user has something in there mounted.
    ! has_mount_in "$state_dir/$name" || continue
    binds+=( --symlink "$CODEX_OWN/$name" "$state_dir/$name" )
  done
  agent_env+=( --setenv CODEX_HOME "$state_dir" --setenv CODEX_SQLITE_HOME "$CODEX_OWN" )
  skill_roots+=( "$state_dir/skills" )
  add_shared_skill_root
}
has_mount_in() {
  local p
  for p in "${!_mode[@]}"; do ! at_or_under "$p" "$1" || return 0; done
  return 1
}

configure_opencode() {
  local config_dir="${OPENCODE_SANDBOX_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}"
  local data_dir="${OPENCODE_SANDBOX_DATA:-${XDG_DATA_HOME:-$HOME/.local/share}/opencode}"
  local state_dir="${OPENCODE_SANDBOX_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/opencode}"
  local cache_dir="${OPENCODE_SANDBOX_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/opencode}"
  bind_state_dir "$config_dir" "$HOME/.config/opencode"
  bind_state_dir "$data_dir" "$HOME/.local/share/opencode"
  [[ ! -d "$state_dir" ]] || bind_state_dir "$state_dir" "$HOME/.local/state/opencode"
  [[ ! -d "$cache_dir" ]] || bind_state_dir "$cache_dir" "$HOME/.cache/opencode"
  skill_roots+=( "$config_dir/skills" )
  add_shared_skill_root
  add_shared_skill_root "$HOME/.claude/skills"
}

configure_crush() {
  local config_dir="${CRUSH_SANDBOX_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/crush}"
  local data_dir="${CRUSH_SANDBOX_DATA:-${XDG_DATA_HOME:-$HOME/.local/share}/crush}"
  bind_state_dir "$config_dir" "$HOME/.config/crush"
  bind_state_dir "$data_dir" "$HOME/.local/share/crush"
  skill_roots+=( "$config_dir/skills" )
  add_shared_skill_root
}

"configure_$AGENT_NAME" "$@"

# Keep the selected executable immutable even when it lives below a writable
# state directory (the standalone Codex install commonly does), and the dirs
# between in place, as above.
_between=(); d="$(dirname "$AGENT_BIN_DIR")"
while [[ "$d" != / && -z "${_state_dirs[$d]:-}" ]]; do _between=( "$d" "${_between[@]}" ); d="$(dirname "$d")"; done
if [[ "$d" != / && -z "${_mode[$AGENT_BIN_DIR]:-}" ]]; then
  for d in "${_between[@]}"; do binds+=( --bind "$d" "$d" ); done
fi
if [[ "$d" != / ]]; then binds+=( --ro-bind "$AGENT_BIN_DIR" "$AGENT_BIN_DIR" )
else bind_ro_around "$AGENT_BIN_DIR"; fi

# Skills may be symlinks outside the selected agent's mounted state. Resolve and
# bind those targets read-only so discovery works without exposing unrelated
# configuration or credentials: an agent can write some of the dirs scanned here,
# so only targets in a known skills dir or SKILL_DIRS are mounted, compared with
# those paths as they are spelled, since a link in one could be an agent's too.
# `find -L` follows the links while walking, so a
# skills directory that is itself a symlink (e.g. ~/.codex/skills ->
# ~/.claude/skills) is descended into rather than reported as a single link, and
# `-xtype l` still reports every link met on the way. Depth 2 covers the root,
# the per-skill directories, and a linked SKILL.md or subdirectory inside a real
# skill directory without walking whole repositories a skill may point at.
declare -A _skill_seen=() _skill_left=()
for _skill_root in "${skill_roots[@]}"; do
  [[ -d "$_skill_root" ]] || continue
  _root_target="$(realpath "$_skill_root")"
  if [[ -L "$_skill_root" ]] && ! skill_target_allowed "$_root_target"; then
    _skill_left[$(dirname "$_root_target")]+=" ${_skill_root##*/}"
    continue
  fi
  while IFS= read -r -d '' _link; do
    _tgt="$(realpath "$_link" 2>/dev/null)" || continue
    [[ -e "$_tgt" && -z "${_skill_seen[$_tgt]:-}" ]] || continue
    _skill_seen[$_tgt]=1
    # Already reachable through a writable mount; a read-only bind on top would
    # only make that part of the workspace read-only.
    at_or_under "$_tgt" "${writable_dirs[@]}" && continue
    at_or_under "$_tgt" "${readable_dirs[@]}" && continue
    # The agent's own state is there already, as far as the sandbox has it.
    [[ -z "$PRIVATE_STATE" || "$PRIVATE_STATE" != "$PRIVATE_INSIDE" ]] || ! at_or_under "$_tgt" "$PRIVATE_STATE" || continue
    if ! at_or_under "$_tgt" "${_skill_dirs[@]}"; then
      _skill_left[$(dirname "$_tgt")]+=" ${_link##*/}"
      continue
    fi
    bind_ro_around "$_tgt"
  done < <(find -L "$_skill_root" -maxdepth 2 -xtype l -print0 2>/dev/null)
done
if [[ ${#_skill_left[@]} -gt 0 ]]; then
  echo "WARNING: some links in the skills dirs lead outside them and SKILL_DIRS, so these aren't mounted. Add the dirs of those you made yourself to skill_dirs in Kronik's config, or to SKILL_DIRS:" >&2
  for d in "${!_skill_left[@]}"; do echo "  $d:${_skill_left[$d]}" >&2; done
fi

# DNS: /etc/resolv.conf is often a symlink into /run (systemd-resolved). The
# /etc bind reproduces that symlink, so we can't bind onto /etc/resolv.conf
# (the path is a dangling symlink into an unmounted /run). Instead bind the real
# target at its own /run path so the existing symlink resolves inside the box.
RESOLV_REAL="$(realpath /etc/resolv.conf 2>/dev/null || true)"
[[ -n "$RESOLV_REAL" && "$RESOLV_REAL" != /etc/* && -e "$RESOLV_REAL" ]] && \
  binds+=( --ro-bind "$RESOLV_REAL" "$RESOLV_REAL" )

# optional extras, only if they exist
[[ -d "$HOME/.local/bin"   ]] && binds+=( --ro-bind "$HOME/.local/bin"   "$HOME/.local/bin"   )
[[ -d "$HOME/.nvm"         ]] && binds+=( --ro-bind "$HOME/.nvm"         "$HOME/.nvm"         )
[[ -d "$HOME/.config/git"  ]] && binds+=( --ro-bind "$HOME/.config/git"  "$HOME/.config/git"  )
[[ -f "$HOME/.gitconfig"   ]] && binds+=( --ro-bind "$HOME/.gitconfig"   "$HOME/.gitconfig"   )

# ~/.local/bin is on the sandbox PATH, but a tool installed into a virtualenv
# (uv tool install, pipx) keeps only a symlink there and the venv holding the
# real program is not mounted, so the link dangles inside and the command is
# "not found" despite appearing on PATH. claude-code-log is the usual casualty.
# Bind the venv behind each such shim read-only, plus the Python install its
# pyvenv.cfg names, which for a uv-managed Python sits outside the venv again
# (the venv's own bin/python is only a symlink to it). Only shims already on the
# sandbox PATH are followed, so this mounts what the PATH already advertises and
# nothing else. NO_VENV_TOOLS=1 skips it and leaves those shims broken.
# An agent may have written the pyvenv.cfg (a venv in a project, linked from
# ~/.local/bin), so what it names is mounted only if it holds a Python.
declare -A _venv_seen
bind_tool_dir() {
  local dir="$1"
  [[ -d "$dir" && -z "${_venv_seen[$dir]:-}" ]] || return 0
  case "$dir" in /usr|/usr/*|/bin|/sbin|/etc|/etc/*) return 0 ;; esac
  ! too_broad "$dir" && ! at_or_under "$dir" "${writable_dirs[@]}" || return 0
  _venv_seen[$dir]=1
  bind_ro_around "$dir"
}
# Whether $1 is the root of a Python install: the standard library is in it.
is_python_root() {
  local lib
  for lib in "$1"/lib/{python,pypy}*/os.py; do [[ ! -f "$lib" ]] || return 0; done
  return 1
}
if [[ "${NO_VENV_TOOLS:-0}" != 1 && -d "$HOME/.local/bin" ]]; then
  for _shim in "$HOME/.local/bin"/*; do
    [[ -L "$_shim" && -x "$_shim" ]] || continue
    _tgt="$(realpath "$_shim" 2>/dev/null)" || continue
    [[ -f "$_tgt" ]] || continue
    _venv="$(dirname "$(dirname "$_tgt")")"            # <venv>/bin/<program>
    [[ -f "$_venv/pyvenv.cfg" ]] || continue
    bind_tool_dir "$_venv"
    # `home` is the interpreter's bin dir; bind its root so lib/ comes too. uv
    # names it through a link (cpython-3.13-linux-... to cpython-3.13.1-...),
    # which the venv's own bin/python goes through, so mount it there as well.
    _home="$(sed -n 's/^[[:space:]]*home[[:space:]]*=[[:space:]]*//p' "$_venv/pyvenv.cfg" | head -1)"
    [[ "$_home" == /* && -d "$_home" ]] || continue
    _root="$(dirname "$(realpath -ms "$_home")")"
    _real="$(realpath "$_root")"
    is_python_root "$_real" && ! too_broad "$_real" || continue
    bind_tool_dir "$_real"
    [[ "$_root" == "$_real" ]] || bind_tool_dir "$_root"
  done
fi

# Playwright installs its browsers under ~/.cache/ms-playwright. That subtree is
# NOT part of the ephemeral home, so browser-based tests (Vitest browser mode,
# Playwright) fail with "Executable doesn't exist". Bind it read-only if present
# (the browser only needs to be executed; its profile/tmp goes elsewhere). Set
# NO_PLAYWRIGHT=1 to skip, or point PLAYWRIGHT_BROWSERS_PATH at a dir under the
# writable workspace and `playwright install` into it instead.
if [[ "${NO_PLAYWRIGHT:-0}" != 1 && -d "$HOME/.cache/ms-playwright" ]]; then
  binds+=( --ro-bind "$HOME/.cache/ms-playwright" "$HOME/.cache/ms-playwright" )
fi

# npm link / global installs. npm's global prefix under nvm lives in the
# read-only ~/.nvm tree, so `npm link` (which writes a symlink into the global
# node_modules, and `npm install -g` which writes bins) fails inside the sandbox.
# Point npm at a writable, persistent prefix instead. Persistent (not tmpfs) so a
# link's target survives between runs and the workspace's node_modules/<pkg>
# symlink doesn't dangle after exit. The linked repo itself must still be mounted
# (PROJECT_ROOT/REF_DIRS to read it, or RW_DIRS if its prepare/build scripts need
# to write). One per workspace: its bin dir comes before the system's on PATH, so
# an agent could leave a `git` there for a sandbox that may use docker or ssh.
# Relocate with NPM_GLOBAL_DIR=path; disable with NO_NPM_GLOBAL=1.
NPM_PREFIX=""
if [[ "${NO_NPM_GLOBAL:-0}" != 1 ]]; then
  NPM_PREFIX="${NPM_GLOBAL_DIR:-$SANDBOX_CACHE_HOME/npm/$WORKSPACE_KEY}"
  mkdir -p "$NPM_PREFIX/lib/node_modules" "$NPM_PREFIX/bin"
  NPM_PREFIX="$(realpath "$NPM_PREFIX")"
  binds+=( --bind "$NPM_PREFIX" "$NPM_PREFIX" )
fi

# Desktop browsers / GUI apps (opt-in). The sandbox has no display socket, so
# anything that wants a window dies with "Missing X server or $DISPLAY".
# ALLOW_GUI=1 binds the host's display socket in, so a browser launched inside
# the sandbox opens a real window on your screen without leaving the boundary
# (its profile sits in the throwaway home and holds none of your logins).
# Wayland by default; GUI_X11=1 uses the X server instead; GUI_GPU=1 adds the
# GPU. See GUI BROWSERS in the header for the trade-offs.
gui_env=(); gui_mode=""; gui_browsers=(); GUI_BIN_IN=""
gui_on=0; [[ "${ALLOW_GUI:-0}" == 1 || "${GUI_X11:-0}" == 1 || "${GUI_GPU:-0}" == 1 ]] && gui_on=1
[[ "${ALLOW_GUI:-}" != 0 ]] || gui_on=0
if [[ "$gui_on" == 1 ]]; then
  uid_g="$(id -u)"; run_dir="/run/user/$uid_g"
  wl_sock="${WAYLAND_DISPLAY:-}"                     # may be a bare name or a path
  [[ -n "$wl_sock" && "$wl_sock" != /* ]] && wl_sock="${XDG_RUNTIME_DIR:-$run_dir}/$wl_sock"
  if   [[ "${GUI_X11:-0}" != 1 && -n "$wl_sock" && -S "$wl_sock" ]]; then gui_mode=wayland
  elif [[ -n "${DISPLAY:-}" ]]; then gui_mode=x11
  fi

  case "$gui_mode" in
    wayland)
      wl_name="$(basename "$wl_sock")"
      # No X socket is bound in this mode, and a Chromium that falls back to X11
      # exits with "Missing X server or $DISPLAY". XDG_SESSION_TYPE is what stops
      # that: Chromium 135+ and Electron read it to select Wayland on their own
      # (verified with Brave 151 and Playwright's bundled Chromium 139). An older
      # build that still defaults to X11 needs --ozone-platform=wayland passed.
      binds+=( --ro-bind "$wl_sock" "$run_dir/$wl_name" )
      gui_env+=( --setenv XDG_RUNTIME_DIR "$run_dir" --setenv WAYLAND_DISPLAY "$wl_name" \
                 --setenv XDG_SESSION_TYPE wayland --setenv ELECTRON_OZONE_PLATFORM_HINT auto )
      echo "note: ALLOW_GUI=1 (wayland): browsers started inside the sandbox open real windows on your display, and their profiles live in the throwaway home, so they vanish on exit." >&2
      ;;
    x11)
      # ":0.0" -> "0". A TCP DISPLAY (ssh X forwarding) has no socket to bind and
      # reaches the server over the shared network namespace instead.
      xnum="${DISPLAY#*:}"; xnum="${xnum%%.*}"
      [[ -S "/tmp/.X11-unix/X$xnum" ]] && binds+=( --ro-bind "/tmp/.X11-unix/X$xnum" "/tmp/.X11-unix/X$xnum" )
      gui_env+=( --setenv DISPLAY "$DISPLAY" --setenv XDG_SESSION_TYPE x11 )
      xauth="${XAUTHORITY:-$HOME/.Xauthority}"
      if [[ -f "$xauth" ]]; then
        # A cookie is kept under the host's name, which isn't the sandbox's, so
        # the sandbox gets this display's under the family that fits any name
        # (ffff). It goes in through a descriptor: no copy stays on the host.
        _cookie="$(mktemp)"
        if xauth -f "$xauth" nlist "$DISPLAY" 2>/dev/null | sed 's/^..../ffff/' | xauth -f "$_cookie" nmerge - >/dev/null 2>&1 && [[ -s "$_cookie" ]]; then
          exec {_cookie_fd}< "$_cookie"
          binds+=( --ro-bind-data "$_cookie_fd" "$xauth" )
        else
          binds+=( --ro-bind "$xauth" "$xauth" )
        fi
        rm -f "$_cookie"
        gui_env+=( --setenv XAUTHORITY "$xauth" )
      fi
      echo "WARNING: the X display is bound into the sandbox; X11 clients are not isolated from each other, so the agent can read the clipboard, keystrokes and screen contents of your other X11 windows. Prefer the Wayland default where the compositor allows it." >&2
      ;;
    *)
      echo "note: ALLOW_GUI=1 but no display was found (\$WAYLAND_DISPLAY and \$DISPLAY are both unset), so GUI apps inside the sandbox will still fail to open a window." >&2
      ;;
  esac

  # Chromium-family browsers live outside /usr (/usr/bin/brave-browser is only a
  # symlink into /opt/brave.com/brave), which the read-only /usr bind doesn't
  # cover. Bind each install dir we can resolve; anything else goes in REF_DIRS.
  if [[ -n "$gui_mode" ]]; then
    declare -A _gui_seen
    for b in brave-browser google-chrome google-chrome-stable chromium chromium-browser \
             microsoft-edge microsoft-edge-stable; do
      bp="$(command -v "$b" 2>/dev/null)" || continue
      rp="$(realpath "$bp" 2>/dev/null)" || continue      # dangling alternatives link
      gui_browsers+=( "$b|$bp" )                          # for the profile wrappers below
      bd="$(dirname "$rp")"
      case "$bd" in /usr|/usr/*|/bin|/sbin) continue ;; esac
      [[ -d "$bd" && -z "${_gui_seen[$bd]:-}" ]] || continue
      _gui_seen[$bd]=1; binds+=( --ro-bind "$bd" "$bd" )
    done
  fi

  # An existing, already-logged-in profile (opt-in). Without this the browser
  # starts on a blank profile in the throwaway home, so every site wants a fresh
  # login and a captcha. GUI_PROFILE names a Chromium user-data-dir to bind in
  # WRITABLE (a browser cannot run on a read-only profile), and wrappers first on
  # PATH point the browser at it, so a plain `brave-browser` opens it; a
  # --user-data-dir the caller passes lands later on the command line and wins.
  if [[ -n "${GUI_PROFILE:-}" && -n "$gui_mode" ]]; then
    prof_src="$(realpath "$GUI_PROFILE" 2>/dev/null || true)"
    [[ -n "$prof_src" && -d "$prof_src" ]] || { echo "GUI_PROFILE not found: $GUI_PROFILE" >&2; exit 1; }
    prof_in="$prof_src"
    if [[ "${GUI_PROFILE_COPY:-0}" == 1 ]]; then
      # Work on a refreshed copy: the real profile can't be corrupted, and the
      # host browser can keep running (Chromium refuses a profile another
      # instance holds open). Caches are skipped because they're big and
      # rebuildable; Singleton* are the host instance's lock files.
      prof_in="${GUI_PROFILE_COPY_DIR:-$SANDBOX_CACHE_HOME/browser-profile}"
      mkdir -p "$prof_in"; prof_in="$(realpath "$prof_in")"
      echo "note: refreshing the sandbox copy of $prof_src (first run copies the whole profile, later runs only the delta)..." >&2
      if command -v rsync >/dev/null 2>&1; then
        rsync -a --delete --exclude 'Singleton*' --exclude 'Cache' --exclude 'Code Cache' \
              --exclude 'GPUCache' --exclude 'ShaderCache' --exclude 'GrShaderCache' \
              --exclude 'DawnCache' --exclude 'DawnGraphiteCache' --exclude 'DawnWebGPUCache' \
              --exclude 'CacheStorage' --exclude 'Crash Reports' \
              "$prof_src/" "$prof_in/"
      else
        cp -a --remove-destination "$prof_src/." "$prof_in/"   # never through a link the agent left
        rm -f "$prof_in"/Singleton*
      fi
    else
      echo "WARNING: GUI_PROFILE binds $prof_src into the sandbox WRITABLE. The agent can read its cookies and logged-in sessions (and the network is open), act as you on every site that profile is signed into, and corrupt or delete the profile itself. GUI_PROFILE_COPY=1 works on a refreshed copy instead, which protects the profile but not the sessions." >&2
      echo "note: Chromium refuses to open a profile another instance already holds, so close the host browser using $prof_src first (or use GUI_PROFILE_COPY=1)." >&2
    fi
    binds+=( --bind "$prof_in" "$prof_in" )

    GUI_BIN_IN="${GUI_BIN_DIR:-$SANDBOX_CACHE_HOME/gui-bin}"
    mkdir -p "$GUI_BIN_IN"
    prof_arg=" --user-data-dir=${prof_in@Q}"
    [[ -n "${GUI_PROFILE_NAME:-}" ]] && prof_arg+=" --profile-directory=${GUI_PROFILE_NAME@Q}"
    # Cookies and passwords are encrypted with a key from the desktop keyring,
    # which the sandbox can't reach, so a profile prepared on the host normally
    # arrives unreadable and Chromium DROPS what it can't decrypt. Pinning the
    # built-in ("basic") store makes both sides use the same key: prepare the
    # profile on the host with --password-store=basic too and its logins survive
    # the trip (verified). With GUI_DBUS=1 the keyring is reachable, so leave
    # Chromium's own detection alone.
    [[ "${GUI_DBUS:-0}" == 1 ]] || prof_arg+=" --password-store=basic"
    for entry in "${gui_browsers[@]}"; do
      wname="${entry%%|*}"; wtarget="${entry#*|}"
      rm -f "$GUI_BIN_IN/$wname"                          # rebuilt each run
      printf '#!/bin/sh\nexec %s%s "$@"\n' "$wtarget" "$prof_arg" > "$GUI_BIN_IN/$wname"
      chmod +x "$GUI_BIN_IN/$wname"
    done
    GUI_BIN_IN="$(realpath "$GUI_BIN_IN")"
    binds+=( --ro-bind "$GUI_BIN_IN" "$GUI_BIN_IN" )
  fi

  # Cookies and saved passwords in a profile created on the desktop are usually
  # encrypted with a key held by the desktop keyring, reached over the session
  # D-Bus (Secret Service). Without that bus the browser falls back to its
  # built-in key, can't decrypt them, and you are logged out again despite the
  # profile being there. GUI_DBUS=1 binds the bus in, at a real cost: it is the
  # whole session bus, so the sandbox can also read every OTHER secret in your
  # keyring and talk to the rest of your desktop.
  if [[ "${GUI_DBUS:-0}" == 1 ]]; then
    dbus_sock="${DBUS_SESSION_BUS_ADDRESS:-}"; dbus_sock="${dbus_sock#unix:path=}"; dbus_sock="${dbus_sock%%,*}"
    [[ -S "$dbus_sock" ]] || dbus_sock="$run_dir/bus"
    if [[ -S "$dbus_sock" ]]; then
      binds+=( --bind "$dbus_sock" "$run_dir/bus" )
      gui_env+=( --setenv DBUS_SESSION_BUS_ADDRESS "unix:path=$run_dir/bus" \
                 --setenv XDG_RUNTIME_DIR "$run_dir" )
      echo "WARNING: GUI_DBUS=1 binds your session D-Bus socket into the sandbox. That reaches the Secret Service (every password in your desktop keyring, not just the browser's), the XDG portals and the rest of your desktop session, so it is a large hole. Use it only when a keyring-encrypted browser profile has to decrypt." >&2
    else
      echo "note: GUI_DBUS=1 but no session bus socket was found (\$DBUS_SESSION_BUS_ADDRESS unset and no $run_dir/bus)." >&2
    fi
  fi

  # Hardware GL. /dev/dri alone isn't enough: mesa reads /sys to identify the
  # card, and without it you get a wall of "MESA-LOADER: failed to retrieve
  # device information" and a software fallback. /sys is bound read-only, but it
  # does expose your hardware and kernel details to the sandbox.
  if [[ "${GUI_GPU:-0}" == 1 ]]; then
    if [[ -d /dev/dri ]]; then
      binds+=( --dev-bind /dev/dri /dev/dri --ro-bind /sys /sys )
      echo "note: GUI_GPU=1 exposes the GPU (/dev/dri) and a read-only /sys to the sandbox." >&2
    else
      echo "note: GUI_GPU=1 but /dev/dri doesn't exist; rendering stays in software." >&2
    fi
  fi
fi

# The X server's abstract socket is in reach whatever the settings above say.
if [[ "$gui_mode" != x11 && -n "${DISPLAY:-}" ]] && command -v xhost >/dev/null 2>&1; then
  _xhost="$(timeout 5 xhost 2>/dev/null || true)"
  if grep -qixF -e "SI:localuser:$(id -un)" -e LOCAL: <<< "$_xhost" || grep -qi '^access control disabled' <<< "$_xhost"; then
    echo "WARNING: your X server lets in every program of yours, the sandboxed agent too: it can read your keystrokes and type into your X11 windows. sandbox/README.md says how to close that." >&2
  fi
fi

# Optional docker access (opt-in). Binding the host docker socket lets the agent
# run `docker`/`docker compose` inside the sandbox — needed if you want it to
# spin up a test stack itself. But the socket is root-equivalent on the
# HOST: anyone who can talk to the daemon can start a container that bind-mounts
# host / as root, so this LARGELY DEFEATS the sandbox. Off unless ALLOW_DOCKER=1.
# Note: containers write via the host daemon to real host paths, so a read-only
# mount of the compose dir does NOT stop the stack from writing its data/certs.
if [[ "${ALLOW_DOCKER:-0}" == 1 ]]; then
  sock="${DOCKER_SOCK:-}"
  if [[ -z "$sock" ]]; then
    for s in /var/run/docker.sock /run/docker.sock; do [[ -S "$s" ]] && { sock="$s"; break; }; done
  fi
  [[ -S "$sock" ]] || { echo "ALLOW_DOCKER=1 but no docker socket found (set DOCKER_SOCK=/path)" >&2; exit 1; }
  binds+=( --bind "$sock" /var/run/docker.sock )
  echo "WARNING: ALLOW_DOCKER=1 mounts the host docker socket ($sock); the sandbox no longer protects the host from this agent." >&2
fi

# Copy a host file into the sandbox's throwaway home, through a descriptor bwrap
# reads: no directory on the host that an agent, or another launch, could change.
# Not into a dir the user has mounted there: bwrap would empty the host's file,
# the very one it is to copy.
user_mounted() { at_or_under "$1" "${!_mode[@]}" "${!_link_to[@]}"; }
copy_in() {
  ! user_mounted "$2" || return 0
  local fd; exec {fd}< "$1"
  binds+=( --perms 0600 --file "$fd" "$2" )
}

# GPG commit signing (see SIGNED COMMITS in the header). Forward the host
# gpg-agent so `git commit` can sign inside the sandbox without shipping the
# secret key in. On automatically when the user's own git config signs commits
# and the repo's doesn't say otherwise; GPG_FORWARD=1 forces it, NO_GPG_FORWARD=1
# disables it. The repo's config alone can't turn it on, since an agent can write
# that. Only public keyring material is copied into a throwaway GNUPGHOME, and
# only the restricted agent socket is forwarded.
# Sets _git_user to the user's value of a git setting, and _git_all to the one
# in force in the workspace.
git_setting() {
  local scope value
  _git_user=""; _git_all=""
  while IFS=$'\t' read -r scope value; do
    _git_all="$value"
    [[ "$scope" == local || "$scope" == worktree ]] || _git_user="$value"
  done < <(git -C "$WORKSPACE" config --show-scope "${@:2}" --get-all "$1" 2>/dev/null || true)
}
gpg_forward=0
if [[ "${NO_GPG_FORWARD:-0}" != 1 ]]; then
  if [[ "${GPG_FORWARD:-0}" == 1 ]]; then
    gpg_forward=1
  else
    _repo_signs=0
    for _setting in commit.gpgsign tag.gpgsign; do
      git_setting "$_setting" --type=bool
      [[ "$_git_all" == true ]] || continue
      if [[ "$_git_user" == true ]]; then gpg_forward=1; else _repo_signs=1; fi
    done
    if [[ "$gpg_forward" == 0 && "$_repo_signs" == 1 ]]; then
      echo "note: only this repo's git config asks for signed commits, and an agent can write that, so the gpg-agent isn't forwarded. GPG_FORWARD=1 forwards it." >&2
    fi
  fi
fi
if [[ "$gpg_forward" == 1 ]]; then
  git_setting gpg.format
  fmt="$_git_all"
  # Nor may the repo turn the user's ssh signing into gpg.
  [[ "${GPG_FORWARD:-0}" == 1 || -z "$_git_user" || "$_git_user" == openpgp ]] || fmt="$_git_user"
  if [[ -n "$fmt" && "$fmt" != openpgp ]]; then
    echo "note: commit signing uses gpg.format=$fmt; agent-sandbox only forwards OpenPGP (gpg) signing, so signing may fail inside the sandbox (NO_GPG_FORWARD=1 to silence)." >&2
  elif ! command -v gpg >/dev/null 2>&1 || ! command -v gpgconf >/dev/null 2>&1; then
    echo "note: commit signing is configured but gpg/gpgconf isn't on the host PATH; skipping gpg-agent forwarding." >&2
  else
    host_gnupg="$(realpath "${GNUPGHOME:-$HOME/.gnupg}" 2>/dev/null || true)"
    gpg_sock="$(gpgconf --list-dirs agent-extra-socket 2>/dev/null || true)"   # restricted: signs, but can't export keys
    if [[ -z "$host_gnupg" || ! -d "$host_gnupg" || ! -S "$gpg_sock" ]]; then
      echo "note: commit signing is configured but the keyring or the gpg-agent's restricted socket (${gpg_sock:-agent-extra-socket}) wasn't found; skipping forwarding (commits may fail to sign)." >&2
    else
      # Public keyring material ONLY, never private-keys-v1.d.
      user_mounted "$HOME/.gnupg" || binds+=( --perms 0700 --dir "$HOME/.gnupg" )
      for f in pubring.kbx pubring.gpg pubring.db trustdb.gpg gpg.conf common.conf; do
        [[ ! -f "$host_gnupg/$f" ]] || copy_in "$host_gnupg/$f" "$HOME/.gnupg/$f"
      done
      uid_n="$(id -u)"
      # Bind the agent socket at the run-dir path gpg derives for the default homedir (gpg 2.4).
      binds+=(
        --bind "$gpg_sock"   "/run/user/$uid_n/gnupg/S.gpg-agent"
      )
      # keyboxd-backed public keyrings (pubring.db) also need its socket.
      host_kbx="$(dirname "$gpg_sock")/S.keyboxd"
      [[ -S "$host_kbx" ]] && binds+=( --bind "$host_kbx" "/run/user/$uid_n/gnupg/S.keyboxd" )
      echo "note: forwarding the host gpg-agent so the sandbox can sign commits; the secret key stays on the host and can't be exported (NO_GPG_FORWARD=1 disables this)." >&2
    fi
  fi
fi

# SSH auth (see SSH AND GITHUB PRs in the header). OFF unless ALLOW_SSH=1: it is
# what lets the agent `git push` over an ssh remote, the first half of opening a
# PR, and a sandbox that can push as you is a weaker sandbox. We forward the
# host ssh-agent rather than mounting ~/.ssh: the agent protocol only signs
# challenges, so the private key never enters the sandbox and can't be read out
# of it. ~/.ssh inside is a throwaway dir with PUBLIC material only: *.pub, plus
# the known_hosts entries for this workspace's git remotes (ssh refuses to
# connect to an unverified host, and non-interactively it can't accept one).
SSH_SOCK_IN=""
ssh_on=0; [[ "${ALLOW_SSH:-0}" == 1 || "${ALLOW_SSH_DIR:-0}" == 1 ]] && ssh_on=1
[[ "${ALLOW_SSH:-}" != 0 ]] || ssh_on=0
if [[ "$ssh_on" == 1 ]]; then
  ssh_hosts=( github.com ); ssh_remote=0; known_hosts=""; unknown_hosts=""
  while read -r _ url _; do                    # hosts this workspace actually talks to
    [[ -n "${url:-}" ]] || continue
    case "$url" in
      ssh://*)   # ssh://[user@]host[:port]/path; known_hosts has [host]:port
        u="${url#ssh://}"; u="${u%%/*}"; u="${u##*@}"
        [[ "$u" != *:* || "$u" == *:22 ]] || u="[${u%:*}]:${u##*:}"
        u="${u%:22}" ;;
      *://*|/*|.*) continue ;;
      *:*) u="${url%%:*}"; u="${u##*@}" ;;   # [user@]host:path
      *) continue ;;
    esac
    ssh_remote=1
    [[ " ${ssh_hosts[*]} " == *" $u "* ]] || ssh_hosts+=( "$u" )
  done < <(git -C "$WORKSPACE" remote -v 2>/dev/null || true)

  if [[ "${ALLOW_SSH_DIR:-0}" == 1 ]]; then
    # Escape hatch for setups agent forwarding can't cover (~/.ssh/config host
    # aliases, ProxyCommand, IdentitiesOnly). Read-only doesn't help here: a
    # private key the agent can READ is a private key it can upload.
    if [[ -d "$HOME/.ssh" ]]; then
      binds+=( --ro-bind "$HOME/.ssh" "$HOME/.ssh" )
      echo "WARNING: ALLOW_SSH_DIR=1 mounts your real ~/.ssh; the agent can read your PRIVATE keys and the network is open, so they can leave the machine." >&2
    fi
  else
    user_mounted "$HOME/.ssh" || binds+=( --perms 0700 --dir "$HOME/.ssh" )
    for f in "$HOME/.ssh"/*.pub; do [[ ! -f "$f" ]] || copy_in "$f" "$HOME/.ssh/$(basename "$f")"; done
    if [[ -f "$HOME/.ssh/known_hosts" ]]; then
      if [[ "${SSH_KNOWN_HOSTS:-}" == all ]]; then
        known_hosts="$(cat "$HOME/.ssh/known_hosts")"
      elif command -v ssh-keygen >/dev/null 2>&1; then
        # -F also matches HashKnownHosts entries (the default on Debian/Ubuntu),
        # which a plain grep can't; drop its "# Host … found:" comment lines.
        for h in "${ssh_hosts[@]}"; do
          found="$(ssh-keygen -F "$h" -f "$HOME/.ssh/known_hosts" 2>/dev/null | grep -v '^#' || true)"
          if [[ -n "$found" ]]; then known_hosts+="$found"$'\n'
          elif [[ "$h" != github.com ]]; then unknown_hosts+=" $h"; fi
        done
      fi
    fi
    [[ -z "$known_hosts" ]] || copy_in <(printf '%s\n' "$known_hosts") "$HOME/.ssh/known_hosts"
  fi

  if [[ -S "${SSH_AUTH_SOCK:-}" ]]; then
    SSH_SOCK_IN="/run/user/$(id -u)/ssh-agent.sock"
    binds+=( --bind "$SSH_AUTH_SOCK" "$SSH_SOCK_IN" )
    if command -v ssh-add >/dev/null 2>&1 && ! ssh-add -l >/dev/null 2>&1; then
      echo "note: forwarding the host ssh-agent, but it holds no keys. Run \`ssh-add\` on the host, or pushes over ssh will fail." >&2
    fi
  elif [[ "$ssh_remote" == 1 && "${ALLOW_SSH_DIR:-0}" != 1 ]]; then
    echo "note: this repo has an ssh remote but no host ssh-agent is running (\$SSH_AUTH_SOCK unset), so the sandbox can't push. Start one and \`ssh-add\` your key on the host." >&2
  fi
  if [[ "${ALLOW_SSH_DIR:-0}" != 1 && "$ssh_remote" == 1 ]] && [[ -z "$known_hosts" || -n "$unknown_hosts" ]]; then
    echo "note: no known_hosts entry for this repo's ssh remote${unknown_hosts:+ (${unknown_hosts# })}, so ssh inside the sandbox will refuse to connect. Connect once from the host first (or SSH_KNOWN_HOSTS=all)." >&2
  fi
fi

# GitHub CLI auth, the other half of opening a PR: `gh pr create` talks to the
# API and needs a token, and gh is also git's credential helper for https
# remotes. Bind gh's config read-only, or pass GH_TOKEN/GITHUB_TOKEN straight
# through if set (that copies the token into the bwrap command line, so it shows
# up in `ps` on the host; the config bind doesn't). Unlike the ssh key, this
# credential really is inside the sandbox and can be exfiltrated, so prefer a
# fine-grained PAT scoped to the repos you want touched. Comes with ALLOW_SSH=1
# (the halves are useless apart); NO_GH_AUTH=1 keeps ssh but drops the token.
gh_env=(); gh_ok=0
if [[ "$ssh_on" == 1 && "${NO_GH_AUTH:-0}" != 1 ]]; then
  gh_tok="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
  if [[ -n "$gh_tok" ]]; then
    gh_env=( --setenv GH_TOKEN "$gh_tok" ); gh_ok=1
  elif [[ -d "$HOME/.config/gh" ]]; then
    binds+=( --ro-bind "$HOME/.config/gh" "$HOME/.config/gh" )
    if grep -q 'oauth_token:' "$HOME/.config/gh/hosts.yml" 2>/dev/null; then gh_ok=1; fi
  fi
  # `gh auth login` puts the token in the desktop keyring when there is one.
  if [[ "$gh_ok" == 0 ]] && command -v gh >/dev/null 2>&1; then
    echo "note: gh has no token in its config (it may be in your keyring, which the sandbox can't reach), so the agent can't open PRs. Set GH_TOKEN, to a fine-grained token if you can." >&2
  fi
  gh_env+=( --setenv GH_NO_UPDATE_NOTIFIER 1 )   # it would try to write the ro config dir
fi

# --- Herdr control socket (opt-in: ALLOW_HERDR=1) ---------------------------
# Lets the agent drive the Herdr pane it runs in: rename its tab, report status,
# open panes. SECURITY: the socket is a host control channel. Through it the
# agent can start commands in new host panes or type into your other panes,
# none of which are sandboxed, so this is a deliberate hole in the sandbox.
# Only the socket file is bound, not ~/.config/herdr (logs, session.json, and
# the ssh-agent link Herdr keeps there stay out). Read-write because connect()
# on a Unix socket needs write permission on it.
herdr_env=()
if [[ "${ALLOW_HERDR:-0}" == 1 ]]; then
  herdr_sock="${HERDR_SOCKET_PATH:-$HOME/.config/herdr/herdr.sock}"
  if [[ "${HERDR_ENV:-}" == 1 && -S "$herdr_sock" ]]; then
    binds+=( --bind "$herdr_sock" "$herdr_sock" )
    herdr_env+=( --setenv HERDR_ENV 1 --setenv HERDR_SOCKET_PATH "$herdr_sock" )
    for herdr_var in HERDR_WORKSPACE_ID HERDR_TAB_ID HERDR_PANE_ID HERDR_BIN_PATH; do
      if [[ -n "${!herdr_var:-}" ]]; then herdr_env+=( --setenv "$herdr_var" "${!herdr_var}" ); fi
    done
  else
    echo "note: ALLOW_HERDR=1, but this isn't a Herdr pane (HERDR_ENV unset or no socket at $herdr_sock), so the agent gets no Herdr control." >&2
  fi
fi

# --- links to the dirs given through one ------------------------------------
# Not where the sandbox has something at, above or below that path already: a
# mount above shows the host's own link, and one below needs a real dir there.
# Anything in binds that looks like such a path counts, which errs on the side
# of no link. Shortest first, as one may lead to what is asked for inside it.
_links=()
while IFS= read -r -d '' p; do
  p="${p#* }"
  for d in "${binds[@]}" "${_links[@]}"; do
    [[ "$d" == /* && "$d" != /tmp ]] || continue
    [[ "$p" != "$d" && "$p" != "$d"/* && "$d" != "$p"/* ]] || continue 2
  done
  binds+=( --symlink "${_link_to[$p]}" "$p" ); _links+=( "$p" )
done < <(for p in "${!_link_to[@]}"; do printf '%d %s\0' "${#p}" "$p"; done | sort -z -n)

# --- host tmp path ---------------------------------------------------------
# Bind the private tmp at its host path too, last so no other mount covers it.
# When it lives under host /tmp, bwrap creates the mountpoint inside the private
# directory itself, which leaves one empty, same-named subdirectory on the host.
[[ -n "$SANDBOX_TMP_DIR" ]] && binds+=( --bind "$SANDBOX_TMP_DIR" "$SANDBOX_TMP_DIR" )

# --- launch ----------------------------------------------------------------
# Tell agents with a supported instruction hook that they are sandboxed so they
# keep outputs where they persist. bwrap enforces the boundary either way.
# Set SANDBOX_NOTE="" to disable, or export your own text to override.
# Only claim ssh works if it actually does (agent forwarded, real key not mounted).
ssh_note=" Your ~/.ssh is not mounted and no ssh agent is reachable, so you cannot push over an ssh remote or open a PR; commit locally and leave pushing to the human operator."
[[ "$ssh_on" == 1 ]] && ssh_note=""
[[ -n "$SSH_SOCK_IN" && "${ALLOW_SSH_DIR:-0}" != 1 ]] && ssh_note=" Your ~/.ssh holds no private keys: ssh authenticates through a forwarded agent socket, so git push works, but you cannot read or copy the key itself."
[[ "$ssh_on" == 1 && "$gh_ok" == 1 ]] && ssh_note+=" gh is logged in, so gh pr create works."
[[ "$ssh_on" == 1 && "$gh_ok" == 0 ]] && ssh_note+=" gh is not logged in, so leave opening PRs to the human operator."
# Browsers: what the agent should believe depends on whether ALLOW_GUI bound a
# display in. Getting it wrong costs real work either way: the agent either
# fights an impossible launch, or never tries one that would have worked.
browser_note=" Browsers cannot run inside this sandbox, so if a browser-automation MCP (such as chrome-devtools) fails to launch or find a browser, that is expected and not a bug for you to fix: such a browser must be started on the host and reached over localhost, which is host-side setup only the human operator can do."
if [[ -n "$gui_mode" ]]; then
  ozone_note=""
  [[ "$gui_mode" == wayland ]] && ozone_note=" The display is Wayland and no X server is reachable, which recent Chromium and Electron builds handle by themselves; if some older browser binary still dies with \"Missing X server or \$DISPLAY\", relaunch it with --ozone-platform=wayland rather than concluding that browsers do not work here."
  profile_note=""
  [[ -n "${GUI_PROFILE:-}" ]] && profile_note=" The browser opens one of the operator's real, logged-in profiles, so it carries their live sessions and anything you do in it is done AS THEM: never sign out, change account settings, delete profile data, or post/send anything from it that the task didn't ask for."
  browser_note=" A real browser CAN run inside this sandbox and its window appears on the human operator's screen, so headed browser testing is available to you.${ozone_note}${profile_note} The browser profile lives in the throwaway home, so it has none of the operator's logins and is discarded on exit; D-Bus errors at startup are expected and harmless. To drive a browser over CDP, start it yourself with --remote-debugging-port=9222 and connect to http://127.0.0.1:9222."
fi
state_note=""
[[ "$AGENT_NAME" != claude ]] || state_note=" Of ~/.claude, only what Claude Code itself keeps there, such as projects, persists: its configuration is read-only, and anything new at its top is discarded."
[[ "$AGENT_NAME" != codex ]] || state_note=" Of ~/.codex, only Codex's own sessions, memories and logs persist, for later agents in this directory: the configuration, hooks and skills there are read-only, and changes to config.toml are gone at the next launch."
SANDBOX_NOTE="${SANDBOX_NOTE-You are running inside a bubblewrap (bwrap) sandbox for safety. Your working directory ($WORKSPACE) and the selected agent state are writable and persist after this session; use the workspace for durable project files.${state_note}${tmp_note} Additional reference directories are READ-ONLY: read them freely, but writes there will fail. Everything else is read-only or not mounted, so most of the host (other projects, ~/.aws, system directories) is unavailable.${ssh_note}${browser_note} Permission prompts are disabled because the sandbox, not the prompts, is the safety boundary.}"
[[ -z "$SANDBOX_NOTE" || -z "${SANDBOX_NOTE_EXTRA:-}" ]] || SANDBOX_NOTE+=" $SANDBOX_NOTE_EXTRA"

toml_quote() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//$'\n'/\\n}"
  value="${value//$'\r'/\\r}"
  value="${value//$'\t'/\\t}"
  printf '"%s"' "$value"
}

for d in "${extra_dirs[@]}"; do
  case "$AGENT_NAME" in
    # With "=": Claude's --add-dir takes every word after it, a prompt included.
    claude|codex) agent_directory_args+=( "--add-dir=$d" ) ;;
  esac
done

if [[ "${NO_SKIP:-0}" != 1 ]]; then
  case "$AGENT_NAME" in
    claude) agent_default_args+=( --dangerously-skip-permissions ) ;;
    codex) agent_default_args+=( --dangerously-bypass-approvals-and-sandbox ) ;;
    opencode) agent_default_args+=( --auto ) ;;
    crush) agent_default_args+=( --yolo ) ;;
  esac
fi

# It can't update itself in here, and would ask at every launch.
[[ "$AGENT_NAME" != codex ]] || agent_default_args+=( -c check_for_update_on_startup=false )

if [[ -n "$SANDBOX_NOTE" ]]; then
  case "$AGENT_NAME" in
    claude) agent_default_args+=( --append-system-prompt "$SANDBOX_NOTE" ) ;;
    codex) agent_default_args+=( -c "developer_instructions=$(toml_quote "$SANDBOX_NOTE")" ) ;;
  esac
fi

# Assemble the agent's argument list. The defaults normally lead, but Codex
# splits its interface into subcommands and clap binds an option to whichever
# command it follows, so options placed before a subcommand never reach it.
# `codex resume` and `fork` take the same options as the bare interactive command,
# so the defaults move in behind them; the other subcommands have their own interfaces
# that reject these options, so they run with the arguments the user supplied
# and nothing else. The kernel boundary does not depend on any of this.
agent_args=( "${agent_default_args[@]}" "${agent_directory_args[@]}" "$@" )
if [[ "$AGENT_NAME" == codex && $# -gt 0 ]]; then
  _subcommand="$1"
  case "$_subcommand" in
    resume|fork)
      shift
      # Without --add-dir: a saved session has its own, and Codex refuses to go on
      # with one when given these.
      agent_args=( "$_subcommand" "${agent_default_args[@]}" "$@" )
      ;;
    exec|e|review|apply|a|login|logout|mcp|mcp-server|proto|debug|cloud|completion|help|\
    agents|plugin|app-server|remote-control|update|doctor|sandbox|queue|archive|unarchive|\
    delete|migrate-rollouts|migrate-nfs-db|exec-server|features)
      agent_args=( "$@" )
      ;;
  esac
fi

# --clearenv is deliberate: pass provider credentials or other required values
# explicitly with PASS_ENV="NAME OTHER_NAME". Values become visible in the host
# bwrap process command line, just like GH_TOKEN below.
pass_env=()
for env_name in ${PASS_ENV:-}; do
  [[ "$env_name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "invalid PASS_ENV name: $env_name" >&2; exit 2; }
  [[ -v "$env_name" ]] || { echo "PASS_ENV variable is unset: $env_name" >&2; exit 2; }
  pass_env+=( --setenv "$env_name" "${!env_name}" )
done

# Provider keys in the environment don't survive --clearenv, and an agent that
# logs in with one then looks logged out. Say which to pass.
_dropped=()
for env_name in ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN OPENAI_API_KEY OPENROUTER_API_KEY GEMINI_API_KEY GROQ_API_KEY; do
  [[ -n "${!env_name:-}" && " ${PASS_ENV:-} " != *" $env_name "* ]] && _dropped+=( "$env_name" )
done
if [[ ${#_dropped[@]} -gt 0 ]]; then
  echo "note: ${_dropped[*]} is set here but doesn't reach the sandbox; add it to PASS_ENV if $AGENT_NAME needs it (its value then shows in the host's process list)." >&2
fi

# Point npm at the writable prefix and put its bin dir first so linked / globally
# installed CLIs resolve (empty array expands to nothing when NO_NPM_GLOBAL=1).
npm_env=(); [[ -n "$NPM_PREFIX" ]] && npm_env=( --setenv NPM_CONFIG_PREFIX "$NPM_PREFIX" )
ssh_env=(); [[ -n "$SSH_SOCK_IN" ]] && ssh_env=( --setenv SSH_AUTH_SOCK "$SSH_SOCK_IN" )
SANDBOX_PATH="${EXTRA_PATH:+$EXTRA_PATH:}${GUI_BIN_IN:+$GUI_BIN_IN:}${NPM_PREFIX:+$NPM_PREFIX/bin:}${NODE_BIN_DIR:+$NODE_BIN_DIR:}$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"

# Herdr, and anything else that names the agent from the pane's foreground
# process, has to recognise it by name, and Claude's native install leaves no
# name to recognise: the launcher on PATH is a symlink to a bare version number
# ($HOME/.local/share/claude/versions/2.1.263), and the exec below uses the
# resolved path, so the process is called "2.1.263". Herdr reads HERDR_AGENT out
# of the wrapper process's environment for exactly this case, so label the bwrap
# process with the agent it is about to run. The label stays on the host process
# (--clearenv keeps it out of the sandbox), changes nothing about how the agent
# starts, and is inert when no such tool is watching. See AGENT MULTIPLEXERS.
if [[ "${NO_HERDR_HINT:-0}" == 1 ]]; then
  unset HERDR_AGENT
else
  case "$AGENT_NAME" in
    claude|codex|opencode) export HERDR_AGENT="$AGENT_NAME" ;;
    # Herdr knows no manifest for the rest, and a label inherited from the
    # launching shell would mislabel the pane, so clear it instead of passing on.
    *) unset HERDR_AGENT ;;
  esac
fi

# On a kernel that allows TIOCSTI (before 6.2, or dev.tty.legacy_tiocsti=1), a
# process can type into the terminal it shares with the host shell, which runs
# that once the agent exits. A session of its own takes the terminal away as the
# controlling one, and with it the signal that the window was resized.
session_args=()
if [[ "$(cat "${TIOCSTI_FILE:-/proc/sys/dev/tty/legacy_tiocsti}" 2>/dev/null || true)" != 0 ]]; then
  session_args=( --new-session )
  echo "note: this kernel lets programs type into their terminal (TIOCSTI), so the agent runs in a session of its own and may not notice when the window is resized. On Linux 6.2 and later, \`sudo sysctl -w dev.tty.legacy_tiocsti=0\` avoids that." >&2
fi

# bwrap looks the pinned paths up by name again, so whether it mounted the right
# ones can only be told in the sandbox, where a swap on the host can't change a
# mount that is made: the agent starts only if each is a mount of what is there
# now. The id alone won't do: through a link, the mount is made elsewhere, and
# the name may show the right dir again, in the mount of the one around it.
# id_at PATH: its device and inode, from one open file, so no swap of the path
# can come between looking where it leads and what that is.
id_at() {
  local fd id
  exec {fd}< "$1"
  [[ "$(readlink "/proc/$BASHPID/fd/$fd")" == "$1" ]] || { echo "$1 has moved since this agent was to start there" >&2; exit 1; }
  id="$(stat -Lc %d:%i "/proc/$BASHPID/fd/$fd")"
  exec {fd}>&-
  REPLY="$id"
}
mount_check=()
if [[ -n "${SANDBOX_PINNED:-}" ]]; then
  _pins=()
  while IFS= read -r p; do
    [[ -z "${_mode[$p]:-}" && "$p" != "${PROJECT_ROOT:-}" ]] || {
      id_at "$p"
      # As /proc/self/mountinfo writes it.
      m="${p//\\/\\134}"; m="${m// /\\040}"; m="${m//$'\t'/\\011}"
      _pins+=( "$p" "$REPLY" "$m" )
    }
  done <<< "$SANDBOX_PINNED"
  # Not the agent's PATH, which has dirs agents can write.
  # shellcheck disable=SC2016
  mount_check=( /bin/sh -c '
    mounted() {
      [ "$(PATH=/usr/bin:/bin stat -c %d:%i "$1")" = "$2" ] || return 1
      while read -r _ _ _ _ at _; do [ "$at" != "$3" ] || return 0; done < /proc/self/mountinfo
      return 1
    }
    n=$1; shift
    while [ "$n" -gt 0 ]; do
      mounted "$1" "$2" "$3" || { echo "$1 has moved while the sandbox started" >&2; exit 1; }
      shift 3; n=$((n - 1))
    done
    exec "$@"' sh "$(( ${#_pins[@]} / 3 ))" "${_pins[@]}" )
fi

in_worktree=()
if [[ -n "${SANDBOX_WORKTREE:-}" ]]; then
  in_worktree=( /bin/sh -c "$(cat "$(dirname "$(realpath "${BASH_SOURCE[0]}")")/worktree.sh")" sh "$SANDBOX_WORKTREE" )
fi

[[ -z "$SHARED_LOGIN" ]] || keep_login
# bwrap holds the lock, and keeps the descriptor from the agent, which could let go of it.
lock_args=(); [[ -z "$CODEX_LOCK" ]] || lock_args=( --sync-fd "$CODEX_LOCK" )

exec "$BWRAP_COMMAND" \
  --unshare-user --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup \
  --hostname agent-sandbox \
  --die-with-parent \
  "${session_args[@]}" \
  "${lock_args[@]}" \
  --clearenv \
  --setenv HOME "$HOME" \
  --setenv USER "${USER:-$(id -un)}" \
  --setenv TERM "${TERM:-xterm-256color}" \
  --setenv COLORTERM "${COLORTERM:-truecolor}" \
  --setenv LANG "${LANG:-C.UTF-8}" \
  --setenv PATH "$SANDBOX_PATH" \
  "${tmp_env[@]}" \
  "${npm_env[@]}" \
  "${ssh_env[@]}" \
  "${gh_env[@]}" \
  "${agent_env[@]}" \
  "${pass_env[@]}" \
  "${gui_env[@]}" \
  "${herdr_env[@]}" \
  --chdir "$WORKSPACE" \
  "${binds[@]}" \
  "${mount_check[@]}" "${in_worktree[@]}" "$AGENT_BIN" "${agent_args[@]}"
