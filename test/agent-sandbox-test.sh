#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../sandbox" && pwd)"
TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$TEST_TMP"' EXIT

mkdir -p "$TEST_TMP/bin" "$TEST_TMP/workspace" "$TEST_TMP/ref" "$TEST_TMP/rw" "$TEST_TMP/host-tmp"

for command_name in claude codex opencode crush; do
  printf '#!/bin/sh\nexit 0\n' > "$TEST_TMP/bin/$command_name"
  chmod +x "$TEST_TMP/bin/$command_name"
done

# Reports the wrapper's own environment first (the HERDR_AGENT tag lives there,
# not in the argument list), then the arguments the script built.
cat > "$TEST_TMP/bin/bwrap" <<'EOF'
#!/bin/sh
printf 'env HERDR_AGENT=%s\n' "${HERDR_AGENT-<unset>}"
printf '%s\n' "$@"
EOF
chmod +x "$TEST_TMP/bin/bwrap"

HOST_NODE="$(command -v node)"
export PATH="$TEST_TMP/bin:/usr/bin:/bin"
export BWRAP_BIN="$TEST_TMP/bin/bwrap"
export TMPDIR="$TEST_TMP/host-tmp"
unset DISPLAY XAUTHORITY GNUPGHOME
export NO_NODE=1 NO_PLAYWRIGHT=1 NO_NPM_GLOBAL=1 NO_GPG_FORWARD=1
export SANDBOX_NOTE="sandbox notice"
export SANDBOX_CACHE_HOME="$TEST_TMP/cache"
# The script makes missing state directories, which mustn't be the user's.
export HOME="$TEST_TMP/default-home"
mkdir -p "$HOME"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

assert_line() {
  local output="$1" expected="$2"
  grep -Fx -- "$expected" <<< "$output" >/dev/null || fail "missing argument: $expected"
}

assert_not_line() {
  local output="$1" unexpected="$2"
  ! grep -Fx -- "$unexpected" <<< "$output" >/dev/null || fail "unexpected argument: $unexpected"
}

# Argument order matters wherever a CLI binds an option to the subcommand it
# follows, so assert the position and not just the presence.
assert_order() {
  local output="$1" first="$2" second="$3" first_at second_at
  first_at="$(grep -Fxn -- "$first" <<< "$output" | head -1 | cut -d: -f1)"
  second_at="$(grep -Fxn -- "$second" <<< "$output" | head -1 | cut -d: -f1)"
  [[ -n "$first_at" && -n "$second_at" && "$first_at" -lt "$second_at" ]] ||
    fail "expected $first before $second"
}

# Assert three consecutive arguments, such as an option and its two operands.
assert_sequence() {
  local output="$1"
  awk -v a="$2" -v b="$3" -v c="$4" \
    'p2 == a && p1 == b && $0 == c { found = 1 } { p2 = p1; p1 = $0 } END { exit !found }' \
    <<< "$output" || fail "missing argument sequence: $2 $3 $4"
}

assert_tmp_is_not_in_memory() {
  ! awk 'p == "--tmpfs" && $0 == "/tmp" { found = 1 } { p = $0 } END { exit !found }' <<< "$1" || fail "/tmp is in memory"
}

run_agent() {
  "$ROOT/agent-sandbox.sh" "$@"
}

make_noexec_chmod() {
  local bin_dir="$1"
  mkdir -p "$bin_dir"
  cat > "$bin_dir/chmod" <<'EOF'
#!/bin/sh
target=""
for argument do target="$argument"; done
if [ -n "${FAKE_NOEXEC_PARENT-}" ]; then
  case "$target" in "$FAKE_NOEXEC_PARENT"/*) exec /usr/bin/chmod 600 "$target" ;; esac
fi
if [ -n "${FAKE_NOEXEC_FALLBACK-}" ]; then
  case "$target" in "$FAKE_NOEXEC_FALLBACK"/*) exec /usr/bin/chmod 600 "$target" ;; esac
fi
exec /usr/bin/chmod "$@"
EOF
  /usr/bin/chmod +x "$bin_dir/chmod"
}

test_claude_adapter() {
  local state="$TEST_TMP/claude-state" output
  mkdir -p "$state"
  output="$(CLAUDE_SANDBOX_HOME="$state" run_agent claude "$TEST_TMP/workspace" -- --model opus)"
  assert_line "$output" "$TEST_TMP/bin/claude"
  assert_line "$output" "--dangerously-skip-permissions"
  assert_line "$output" "--append-system-prompt"
  assert_line "$output" "sandbox notice"
  assert_line "$output" "--model"
  assert_line "$output" "opus"
}

test_worktree_is_made_in_the_sandbox() {
  local state="$TEST_TMP/codex-worktree-state" output
  mkdir -p "$state"
  output="$(CODEX_SANDBOX_HOME="$state" SANDBOX_WORKTREE=gizmo run_agent codex "$TEST_TMP/workspace")"
  assert_sequence "$output" sh gizmo "$TEST_TMP/bin/codex"
  assert_line "$output" 'cd "$dir" || exit 1'
  [[ ! -e "$TEST_TMP/workspace/.claude/worktrees" ]] || fail "the worktree was made on the host"
  output="$(CODEX_SANDBOX_HOME="$state" run_agent codex "$TEST_TMP/workspace")"
  assert_not_line "$output" 'cd "$dir" || exit 1'
}

test_codex_adapter() {
  local state="$TEST_TMP/codex-state" output
  mkdir -p "$state"
  output="$(CODEX_SANDBOX_HOME="$state" run_agent codex "$TEST_TMP/workspace" -- --model gpt-test)"
  assert_line "$output" "$TEST_TMP/bin/codex"
  assert_line "$output" "--dangerously-bypass-approvals-and-sandbox"
  assert_line "$output" "-c"
  assert_line "$output" 'developer_instructions="sandbox notice"'
  assert_line "$output" "gpt-test"
}

test_opencode_adapter() {
  local config="$TEST_TMP/opencode-config" data="$TEST_TMP/opencode-data" output
  mkdir -p "$config" "$data"
  output="$(OPENCODE_SANDBOX_CONFIG="$config" OPENCODE_SANDBOX_DATA="$data" run_agent opencode "$TEST_TMP/workspace")"
  assert_line "$output" "$TEST_TMP/bin/opencode"
  assert_line "$output" "--auto"
  assert_line "$output" "$HOME/.config/opencode"
  assert_line "$output" "$HOME/.local/share/opencode"
}

test_crush_adapter() {
  local config="$TEST_TMP/crush-config" data="$TEST_TMP/crush-data" output
  mkdir -p "$config" "$data"
  output="$(CRUSH_SANDBOX_CONFIG="$config" CRUSH_SANDBOX_DATA="$data" run_agent crush "$TEST_TMP/workspace")"
  assert_line "$output" "$TEST_TMP/bin/crush"
  assert_line "$output" "--yolo"
  assert_line "$output" "$HOME/.config/crush"
  assert_line "$output" "$HOME/.local/share/crush"
}

test_mounts_and_no_skip() {
  local state="$TEST_TMP/claude-mount-state" output
  mkdir -p "$state"
  output="$(CLAUDE_SANDBOX_HOME="$state" NO_SKIP=1 REF_DIRS="$TEST_TMP/ref" RW_DIRS="$TEST_TMP/rw" run_agent claude "$TEST_TMP/workspace")"
  assert_line "$output" "--ro-bind"
  assert_line "$output" "$TEST_TMP/ref"
  assert_line "$output" "--bind"
  assert_line "$output" "$TEST_TMP/rw"
  assert_line "$output" "--add-dir=$TEST_TMP/ref"
  assert_not_line "$output" "--dangerously-skip-permissions"
}

test_private_tmp_is_host_backed() {
  local state="$TEST_TMP/private-tmp-state" tmp_parent="$TEST_TMP/private-tmp-parent"
  local output notice sandbox_tmp mode
  mkdir -p "$state" "$tmp_parent"

  notice="$(mktemp)"
  output="$(TMPDIR="$tmp_parent" CLAUDE_SANDBOX_HOME="$state" run_agent claude "$TEST_TMP/workspace" 2>"$notice")"
  sandbox_tmp="$(find "$tmp_parent" -mindepth 1 -maxdepth 1 -type d -name 'agent-sandbox-claude.*' -print -quit)"

  [[ -n "$sandbox_tmp" ]] || fail "private host-backed tmp directory was not created"
  mode="$(stat -c '%a' "$sandbox_tmp")"
  [[ "$mode" == 700 ]] || fail "private tmp mode is $mode, expected 700"
  assert_line "$output" "--bind"
  assert_line "$output" "$sandbox_tmp"
  assert_line "$output" "/tmp"
  assert_tmp_is_not_in_memory "$output"
  # Also bound at its host path, and TMPDIR points there, so paths agents
  # report can be opened on the host.
  assert_sequence "$output" "--bind" "$sandbox_tmp" "$sandbox_tmp"
  assert_sequence "$output" "--setenv" "TMPDIR" "$sandbox_tmp"
  grep -Fx -- "Sandbox /tmp is available on the host at: $sandbox_tmp" "$notice" >/dev/null ||
    fail "sandbox tmp host path was not reported"
}

test_noexec_tmp_uses_host_backed_cache_fallback() {
  local state="$TEST_TMP/noexec-state" primary="$TEST_TMP/noexec-primary"
  local cache="$TEST_TMP/noexec-cache" fake_bin="$TEST_TMP/noexec-bin"
  local output notice sandbox_tmp abandoned_tmp
  mkdir -p "$state" "$primary" "$cache/tmp"
  make_noexec_chmod "$fake_bin"

  notice="$(mktemp)"
  output="$(PATH="$fake_bin:$PATH" FAKE_NOEXEC_PARENT="$primary" TMPDIR="$primary" \
    SANDBOX_CACHE_HOME="$cache" CLAUDE_SANDBOX_HOME="$state" \
    run_agent claude "$TEST_TMP/workspace" 2>"$notice")"
  sandbox_tmp="$(find "$cache/tmp" -mindepth 1 -maxdepth 1 -type d -name 'agent-sandbox-claude.*' -print -quit)"
  abandoned_tmp="$(find "$primary" -mindepth 1 -maxdepth 1 -type d -name 'agent-sandbox-claude.*' -print -quit)"

  [[ -n "$sandbox_tmp" ]] || fail "executable cache fallback was not created"
  [[ -z "$abandoned_tmp" ]] || fail "failed noexec tmp directory was not removed"
  assert_line "$output" "$sandbox_tmp"
  assert_tmp_is_not_in_memory "$output"
  grep -F -- "does not allow execution" "$notice" >/dev/null ||
    fail "noexec fallback was not reported"
}

test_noexec_tmp_uses_tmpfs_when_cache_is_also_noexec() {
  local state="$TEST_TMP/noexec-all-state" primary="$TEST_TMP/noexec-all-primary"
  local cache="$TEST_TMP/noexec-all-cache" fake_bin="$TEST_TMP/noexec-all-bin"
  local output notice
  mkdir -p "$state" "$primary" "$cache/tmp"
  make_noexec_chmod "$fake_bin"

  notice="$(mktemp)"
  output="$(PATH="$fake_bin:$PATH" FAKE_NOEXEC_PARENT="$primary" \
    FAKE_NOEXEC_FALLBACK="$cache/tmp" TMPDIR="$primary" SANDBOX_CACHE_HOME="$cache" \
    CLAUDE_SANDBOX_HOME="$state" run_agent claude "$TEST_TMP/workspace" 2>"$notice")"

  assert_line "$output" "--tmpfs"
  assert_line "$output" "/tmp"
  assert_not_line "$output" "TMPDIR"
  grep -F -- "using an in-memory /tmp" "$notice" >/dev/null ||
    fail "tmpfs fallback was not reported"
}

test_explicit_environment_passthrough() {
  local state="$TEST_TMP/env-state" output
  mkdir -p "$state"
  output="$(CLAUDE_SANDBOX_HOME="$state" PASS_ENV=TEST_AGENT_TOKEN TEST_AGENT_TOKEN=secret-value run_agent claude "$TEST_TMP/workspace")"
  assert_line "$output" "--setenv"
  assert_line "$output" "TEST_AGENT_TOKEN"
  assert_line "$output" "secret-value"
}

test_first_run_creates_state_directories() {
  local config="$TEST_TMP/new-crush-config" data="$TEST_TMP/new-crush-data"
  CRUSH_SANDBOX_CONFIG="$config" CRUSH_SANDBOX_DATA="$data" run_agent crush "$TEST_TMP/workspace" >/dev/null
  [[ -d "$config" ]] || fail "Crush config directory was not created"
  [[ -d "$data" ]] || fail "Crush data directory was not created"
}

test_codex_notice_is_valid_toml_string() {
  local state="$TEST_TMP/codex-quoted-state" output
  mkdir -p "$state"
  output="$(CODEX_SANDBOX_HOME="$state" SANDBOX_NOTE=$'say "hello"\nC:\\tmp' run_agent codex "$TEST_TMP/workspace")"
  assert_line "$output" 'developer_instructions="say \"hello\"\nC:\\tmp"'
}

test_skill_links_resolve_through_symlinked_root() {
  # ~/.codex/skills is itself a link to a shared skills dir, whose entries link
  # to skills kept in a source checkout. Both levels must be bound read-only.
  local state="$TEST_TMP/codex-skills-state" shared="$TEST_TMP/shared-skills" src="$TEST_TMP/src-skills" output
  mkdir -p "$state" "$shared" "$src/brief" "$src/nested/skills/solid"
  ln -s "$src/brief" "$shared/brief"
  ln -s "$src/nested/skills/solid" "$shared/solid"
  ln -s "$shared" "$state/skills"
  output="$(CODEX_SANDBOX_HOME="$state" SKILL_DIRS="$shared:$src" run_agent codex "$TEST_TMP/workspace")"
  assert_line "$output" "$shared"
  assert_line "$output" "$src/brief"
  assert_line "$output" "$src/nested/skills/solid"
}

test_skill_links_inside_real_skill_dir_resolve() {
  local state="$TEST_TMP/codex-deep-state" src="$TEST_TMP/deep-src" output
  mkdir -p "$state/skills/myskill" "$src"
  printf '# skill\n' > "$src/SKILL.md"
  ln -s "$src/SKILL.md" "$state/skills/myskill/SKILL.md"
  output="$(CODEX_SANDBOX_HOME="$state" SKILL_DIRS="$src" run_agent codex "$TEST_TMP/workspace")"
  assert_line "$output" "$src/SKILL.md"
}

test_shared_agents_skills_are_mounted() {
  local home="$TEST_TMP/home" state="$TEST_TMP/codex-shared-state" src="$TEST_TMP/agents-src" output
  mkdir -p "$home/.agents/skills" "$state" "$src/grilling"
  ln -s "$src/grilling" "$home/.agents/skills/grilling"
  output="$(HOME="$home" CODEX_SANDBOX_HOME="$state" SKILL_DIRS="$src" run_agent codex "$TEST_TMP/workspace")"
  assert_line "$output" "$home/.agents/skills"
  assert_line "$output" "$src/grilling"
}

test_shared_skill_roots_need_authorized_targets() {
  local home="$TEST_TMP/shared-root-home" src="$TEST_TMP/shared-root-source" output
  mkdir -p "$home/.agents" "$home/.claude" "$src"
  ln -s "$src" "$home/.agents/skills"
  ln -s "$src" "$home/.claude/skills"
  output="$(HOME="$home" run_agent opencode "$TEST_TMP/workspace" 2>&1)"
  assert_not_line "$output" "$src"
  grep -F "shared skills root $home/.agents/skills" <<< "$output" >/dev/null || fail "the shared root wasn't reported"
  grep -F "shared skills root $home/.claude/skills" <<< "$output" >/dev/null || fail "Claude's shared root wasn't reported"
  output="$(HOME="$home" SKILL_DIRS="$src" run_agent opencode "$TEST_TMP/workspace")"
  assert_sequence "$output" --ro-bind "$src" "$home/.agents/skills"
  assert_sequence "$output" --ro-bind "$src" "$home/.claude/skills"
}

test_agent_bwrap_is_preferred_over_bwrap() {
  local dir="$TEST_TMP/agent-bwrap-bin" output
  mkdir -p "$dir"
  printf '#!/bin/sh\necho agent-bwrap ran\n' > "$dir/agent-bwrap"
  chmod +x "$dir/agent-bwrap"
  output="$(unset BWRAP_BIN; PATH="$dir:$PATH" run_agent crush "$TEST_TMP/workspace")"
  assert_line "$output" "agent-bwrap ran"
}

test_bwrap_is_used_without_agent_bwrap() {
  local output
  output="$(unset BWRAP_BIN; run_agent crush "$TEST_TMP/workspace")"
  assert_line "$output" "--yolo"
}

test_bwrap_bin_overrides_agent_bwrap() {
  local dir="$TEST_TMP/agent-bwrap-bin" output
  mkdir -p "$dir"
  printf '#!/bin/sh\necho agent-bwrap ran\n' > "$dir/agent-bwrap"
  chmod +x "$dir/agent-bwrap"
  output="$(PATH="$dir:$PATH" run_agent crush "$TEST_TMP/workspace")"
  assert_not_line "$output" "agent-bwrap ran"
  assert_line "$output" "--yolo"
}

test_herdr_agent_tag_labels_the_wrapper_only() {
  local state="$TEST_TMP/herdr-state" output
  mkdir -p "$state"
  output="$(CLAUDE_SANDBOX_HOME="$state" run_agent claude "$TEST_TMP/workspace")"
  assert_line "$output" "env HERDR_AGENT=claude"
  # Only the host-side bwrap process is labelled; --clearenv keeps the tag out
  # of the sandbox, so it must not be passed in with --setenv as well.
  assert_not_line "$output" "HERDR_AGENT"
}

test_herdr_agent_tag_is_cleared_for_unknown_agents() {
  local config="$TEST_TMP/herdr-crush-config" data="$TEST_TMP/herdr-crush-data" output
  output="$(HERDR_AGENT=claude CRUSH_SANDBOX_CONFIG="$config" CRUSH_SANDBOX_DATA="$data" \
    run_agent crush "$TEST_TMP/workspace")"
  assert_line "$output" "env HERDR_AGENT=<unset>"
}

test_herdr_agent_tag_can_be_disabled() {
  local state="$TEST_TMP/herdr-off-state" output
  mkdir -p "$state"
  output="$(NO_HERDR_HINT=1 CLAUDE_SANDBOX_HOME="$state" run_agent claude "$TEST_TMP/workspace")"
  assert_line "$output" "env HERDR_AGENT=<unset>"
}

test_herdr_control_is_off_by_default() {
  local state="$TEST_TMP/herdr-ctl-off-state" sock="$TEST_TMP/herdr.sock" output
  mkdir -p "$state"
  python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$sock"
  output="$(HERDR_ENV=1 HERDR_SOCKET_PATH="$sock" HERDR_PANE_ID=w1:p1 \
    CLAUDE_SANDBOX_HOME="$state" run_agent claude "$TEST_TMP/workspace")"
  assert_not_line "$output" "$sock"
  assert_not_line "$output" "HERDR_ENV"
  assert_not_line "$output" "HERDR_PANE_ID"
}

test_herdr_control_binds_only_the_socket_and_ids() {
  local state="$TEST_TMP/herdr-ctl-state" sock="$TEST_TMP/herdr-ctl.sock" output
  mkdir -p "$state"
  python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$sock"
  output="$(ALLOW_HERDR=1 HERDR_ENV=1 HERDR_SOCKET_PATH="$sock" HERDR_WORKSPACE_ID=w1 \
    HERDR_TAB_ID=w1:t1 HERDR_PANE_ID=w1:p1 HERDR_STARTUP_CWD=/somewhere \
    CLAUDE_SANDBOX_HOME="$state" run_agent claude "$TEST_TMP/workspace")"
  # read-write bind of the socket onto itself: --bind <sock> <sock>
  tr '\n' ' ' <<< "$output" | grep -F -- " --bind $sock $sock " >/dev/null ||
    fail "socket is not bound read-write"
  assert_line "$output" "HERDR_ENV"
  assert_line "$output" "HERDR_SOCKET_PATH"
  assert_line "$output" "HERDR_WORKSPACE_ID"
  assert_line "$output" "w1:t1"
  assert_line "$output" "w1:p1"
  assert_not_line "$output" "HERDR_STARTUP_CWD"
}

test_herdr_control_without_a_herdr_pane_only_warns() {
  local state="$TEST_TMP/herdr-ctl-none-state" output
  mkdir -p "$state"
  output="$(unset HERDR_ENV; ALLOW_HERDR=1 HERDR_SOCKET_PATH="$TEST_TMP/missing.sock" \
    CLAUDE_SANDBOX_HOME="$state" run_agent claude "$TEST_TMP/workspace" 2>&1)"
  grep -F "isn't a Herdr pane" <<< "$output" >/dev/null || fail "missing ALLOW_HERDR warning"
  assert_not_line "$output" "HERDR_ENV"
}

make_venv_shim_home() {
  # ~/.local/bin/tool -> <venv>/bin/tool, the shape `uv tool install` and pipx
  # leave behind, plus a shim whose target is not a venv entry point at all.
  local home="$1" venv="$2" py="$3" plain="$4"
  mkdir -p "$home/.local/bin" "$venv/bin" "$py/bin" "$py/lib/python3.13" "$plain/bin"
  touch "$py/lib/python3.13/os.py"
  printf 'home = %s/bin\nversion = 3.13.1\n' "$py" > "$venv/pyvenv.cfg"
  printf '#!/bin/sh\nexit 0\n' > "$venv/bin/tool"
  printf '#!/bin/sh\nexit 0\n' > "$plain/bin/other"
  chmod +x "$venv/bin/tool" "$plain/bin/other"
  ln -s "$venv/bin/tool" "$home/.local/bin/tool"
  ln -s "$plain/bin/other" "$home/.local/bin/other"
}

test_venv_backed_shims_reach_into_the_sandbox() {
  local home="$TEST_TMP/venv-home" venv="$TEST_TMP/venv-tool" py="$TEST_TMP/venv-python" \
        plain="$TEST_TMP/venv-plain" output
  make_venv_shim_home "$home" "$venv" "$py" "$plain"
  output="$(HOME="$home" run_agent claude "$TEST_TMP/workspace")"
  assert_line "$output" "$venv"
  # The interpreter lives outside the venv when uv manages the Python, and the
  # venv's own bin/python is only a symlink to it.
  assert_line "$output" "$py"
  # A shim that is not a virtualenv entry point brings nothing in with it.
  assert_not_line "$output" "$plain/bin"
}

test_venv_tools_can_be_disabled() {
  local home="$TEST_TMP/venv-off-home" venv="$TEST_TMP/venv-off-tool" py="$TEST_TMP/venv-off-python" \
        plain="$TEST_TMP/venv-off-plain" output
  make_venv_shim_home "$home" "$venv" "$py" "$plain"
  output="$(NO_VENV_TOOLS=1 HOME="$home" run_agent claude "$TEST_TMP/workspace")"
  assert_not_line "$output" "$venv"
  assert_not_line "$output" "$py"
}

test_claude_runs_without_a_claude_json() {
  local home="$TEST_TMP/no-claude-json-home" output
  mkdir -p "$home"
  output="$(HOME="$home" run_agent claude "$TEST_TMP/workspace")"
  assert_line "$output" "$TEST_TMP/bin/claude"
}

test_skill_link_into_workspace_is_not_rebound_read_only() {
  local state="$TEST_TMP/codex-ws-state" output
  mkdir -p "$state/skills" "$TEST_TMP/workspace/.agents/skills/local"
  ln -s "$TEST_TMP/workspace/.agents/skills/local" "$state/skills/local"
  output="$(CODEX_SANDBOX_HOME="$state" run_agent codex "$TEST_TMP/workspace")"
  assert_not_line "$output" "$TEST_TMP/workspace/.agents/skills/local"
}

test_codex_resume_keeps_its_subcommand_and_the_defaults() {
  local state="$TEST_TMP/codex-resume-state" output
  mkdir -p "$state"
  output="$(cd "$TEST_TMP/workspace" && CODEX_SANDBOX_HOME="$state" run_agent codex resume --last)"
  assert_line "$output" "--chdir"
  assert_line "$output" "$TEST_TMP/workspace"
  assert_line "$output" "resume"
  assert_line "$output" "--last"
  assert_order "$output" "resume" "--dangerously-bypass-approvals-and-sandbox"
  assert_order "$output" "resume" "-c"
}

test_codex_subcommands_with_their_own_interface_get_no_defaults() {
  local state="$TEST_TMP/codex-exec-state" output
  mkdir -p "$state"
  output="$(cd "$TEST_TMP/workspace" && CODEX_SANDBOX_HOME="$state" run_agent codex exec "write a test")"
  assert_line "$output" "exec"
  assert_line "$output" "write a test"
  assert_not_line "$output" "--dangerously-bypass-approvals-and-sandbox"
  assert_not_line "$output" 'developer_instructions="sandbox notice"'
}

test_bare_directory_name_is_still_the_workspace() {
  local state="$TEST_TMP/codex-bare-state" output
  mkdir -p "$state" "$TEST_TMP/workspace/nested"
  output="$(cd "$TEST_TMP/workspace" && CODEX_SANDBOX_HOME="$state" run_agent codex nested)"
  assert_order "$output" "--chdir" "$TEST_TMP/workspace/nested"
  assert_not_line "$output" "nested"
}

test_ro_binds_mount_read_only_before_the_workspace_and_are_not_advertised() {
  local state="$TEST_TMP/ro-state" code="$TEST_TMP/ro-code" output
  mkdir -p "$state" "$code/worktree" "$TEST_TMP/ro-sockets"
  printf 'log\n' > "$TEST_TMP/ro-file.log"
  output="$(CLAUDE_SANDBOX_HOME="$state" RO_BINDS="$code:$TEST_TMP/ro-sockets::$TEST_TMP/ro-file.log" \
    run_agent claude "$code/worktree")"
  assert_sequence "$output" --ro-bind "$code" "$code"
  assert_sequence "$output" --ro-bind "$TEST_TMP/ro-sockets" "$TEST_TMP/ro-sockets"
  assert_sequence "$output" --ro-bind "$TEST_TMP/ro-file.log" "$TEST_TMP/ro-file.log"
  # The workspace inside it is bound writable after it, so it stays writable.
  assert_sequence "$output" --bind "$code/worktree" "$code/worktree"
  local ro_at rw_at
  ro_at="$(awk -v p="$code" 'prev == "--ro-bind" && $0 == p { print NR; exit } { prev = $0 }' <<< "$output")"
  rw_at="$(awk -v p="$code/worktree" 'prev == "--bind" && $0 == p { print NR; exit } { prev = $0 }' <<< "$output")"
  [[ "$ro_at" -lt "$rw_at" ]] || fail "RO_BINDS is mounted after the workspace, over it"
  ! grep -F -- "--add-dir" <<< "$output" >/dev/null || fail "an RO_BINDS entry was advertised"
}

test_ro_binds_inside_a_writable_dir_stay_read_only() {
  local state="$TEST_TMP/ro-in-rw-state" src="$TEST_TMP/ro-in-rw" output
  mkdir -p "$state" "$src/tool/worktree"
  output="$(CLAUDE_SANDBOX_HOME="$state" RW_DIRS="$src" RO_BINDS="$src/tool" run_agent claude "$src/tool/worktree")"
  local rw_at ro_at ws_at
  rw_at="$(awk -v p="$src" 'prev == "--bind" && $0 == p { n = NR } { prev = $0 } END { print n }' <<< "$output")"
  ro_at="$(awk -v p="$src/tool" 'prev == "--ro-bind" && $0 == p { n = NR } { prev = $0 } END { print n }' <<< "$output")"
  ws_at="$(awk -v p="$src/tool/worktree" 'prev == "--bind" && $0 == p { n = NR } { prev = $0 } END { print n }' <<< "$output")"
  [[ -n "$rw_at" && -n "$ro_at" && -n "$ws_at" ]] || fail "a mount is missing"
  [[ "$ro_at" -gt "$rw_at" ]] || fail "the writable dir is mounted over the read-only one inside it"
  [[ "$ws_at" -gt "$ro_at" ]] || fail "the read-only dir is mounted over the workspace inside it"
}

test_ro_binds_refuse_home_and_missing_paths() {
  local home="$TEST_TMP/ro-home" state="$TEST_TMP/ro-refuse-state" output
  mkdir -p "$home" "$state"
  ! output="$(HOME="$home" CLAUDE_SANDBOX_HOME="$state" RO_BINDS="$home" run_agent claude "$TEST_TMP/workspace" 2>&1)" ||
    fail "RO_BINDS mounted \$HOME"
  grep -F "too broad" <<< "$output" >/dev/null || fail "no reason given for refusing \$HOME"
  ! CLAUDE_SANDBOX_HOME="$state" RO_BINDS="$TEST_TMP/nope" run_agent claude "$TEST_TMP/workspace" >/dev/null 2>&1 ||
    fail "a missing RO_BINDS entry was accepted"
}

test_rw_dirs_and_project_root_refuse_home_and_its_parents() {
  local home="$TEST_TMP/rw-home/me" state="$TEST_TMP/rw-refuse-state" output
  mkdir -p "$home" "$state"
  ! output="$(HOME="$home" CLAUDE_SANDBOX_HOME="$state" RW_DIRS="$home" run_agent claude "$TEST_TMP/workspace" 2>&1)" ||
    fail "RW_DIRS mounted \$HOME writable"
  grep -F "RW_DIRS entry is too broad" <<< "$output" >/dev/null || fail "no reason given for refusing \$HOME in RW_DIRS"
  ! output="$(HOME="$home" CLAUDE_SANDBOX_HOME="$state" PROJECT_ROOT="$TEST_TMP/rw-home" run_agent claude "$TEST_TMP/workspace" 2>&1)" ||
    fail "PROJECT_ROOT mounted a parent of \$HOME"
  grep -F "PROJECT_ROOT is too broad" <<< "$output" >/dev/null || fail "no reason given for refusing a parent of \$HOME"
}

test_extra_path_comes_first_on_the_sandbox_path() {
  local state="$TEST_TMP/path-state" output
  mkdir -p "$state"
  output="$(CLAUDE_SANDBOX_HOME="$state" EXTRA_PATH="/opt/a/bin:/opt/b/bin" run_agent claude "$TEST_TMP/workspace")"
  grep -Fx -- "/opt/a/bin:/opt/b/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" <<< "$output" >/dev/null ||
    fail "EXTRA_PATH isn't first on the sandbox PATH"
}

test_sandbox_note_extra_is_appended() {
  local state="$TEST_TMP/note-state" output
  mkdir -p "$state"
  output="$(CLAUDE_SANDBOX_HOME="$state" SANDBOX_NOTE_EXTRA="and more" run_agent claude "$TEST_TMP/workspace")"
  assert_line "$output" "sandbox notice and more"
  output="$(CLAUDE_SANDBOX_HOME="$state" SANDBOX_NOTE="" SANDBOX_NOTE_EXTRA="and more" run_agent claude "$TEST_TMP/workspace")"
  assert_not_line "$output" "--append-system-prompt"
}

test_unpassed_provider_key_is_reported() {
  local state="$TEST_TMP/key-state" output
  mkdir -p "$state"
  output="$(CLAUDE_SANDBOX_HOME="$state" ANTHROPIC_API_KEY=sk-test run_agent claude "$TEST_TMP/workspace" 2>&1 >/dev/null)"
  grep -F "ANTHROPIC_API_KEY is set here but doesn't reach the sandbox" <<< "$output" >/dev/null ||
    fail "a dropped provider key wasn't reported"
  output="$(CLAUDE_SANDBOX_HOME="$state" ANTHROPIC_API_KEY=sk-test PASS_ENV=ANTHROPIC_API_KEY run_agent claude "$TEST_TMP/workspace" 2>&1 >/dev/null)"
  ! grep -F "ANTHROPIC_API_KEY" <<< "$output" >/dev/null || fail "a passed provider key was reported"
}

# The paths something of the host's is mounted on.
mounted() {
  awk 'p2 ~ /^--(ro-)?bind$/ { print } { p2 = p1; p1 = $0 }' <<< "$1"
}

# The mode of the last mount on a path: --bind, --ro-bind, or nothing.
mount_mode() {
  awk -v p="$2" 'p1 ~ /^--(ro-)?bind$/ && $0 == p { m = p1 } p2 ~ /^--(ro-)?bind$/ && $0 == p { m = p2 } { p2 = p1; p1 = $0 } END { print m }' <<< "$1"
}

# Assert that the last mount on the second path comes after the first's.
assert_mounted_over() {
  local at_a at_b
  at_a="$(awk -v p="$2" 'p1 ~ /^--(ro-)?bind$/ && $0 == p { n = NR } { p1 = $0 } END { print n+0 }' <<< "$1")"
  at_b="$(awk -v p="$3" 'p1 ~ /^--(ro-)?bind$/ && $0 == p { n = NR } { p1 = $0 } END { print n+0 }' <<< "$1")"
  [[ "$at_a" -gt 0 && "$at_b" -gt "$at_a" ]] || fail "$3 isn't mounted over $2"
}

refused() {
  local why="$1" output; shift
  ! output="$("$@" 2>&1)" || fail "accepted, expected: $why"
  grep -F -- "$why" <<< "$output" >/dev/null || fail "no such reason given: $why"
}

test_skill_links_elsewhere_are_reported_and_not_mounted() {
  local home="$TEST_TMP/skill-home" output
  mkdir -p "$home/.claude/skills" "$home/.ssh" "$home/.codex" "$TEST_TMP/ref/skills/a"
  ln -s "$home/.ssh" "$home/.claude/skills/planted"
  ln -s "$TEST_TMP/ref/skills/a" "$home/.claude/skills/a"
  output="$(HOME="$home" REF_DIRS="$TEST_TMP/ref" run_agent claude "$TEST_TMP/workspace" 2>&1)"
  assert_not_line "$output" "$home/.ssh"
  grep -Fx "  $home: planted" <<< "$output" >/dev/null || fail "the link wasn't reported"
  ! grep -F "  $TEST_TMP/ref" <<< "$output" >/dev/null || fail "a link into a mounted dir was reported"
  # A skills dir that is itself a planted link doesn't vouch for its target.
  rm -r "$home/.claude/skills"; ln -s "$home/.ssh" "$home/.claude/skills"
  ln -s "$home/.claude/skills" "$home/.codex/skills"
  output="$(HOME="$home" run_agent codex "$TEST_TMP/workspace" 2>/dev/null)"
  assert_not_line "$output" "$home/.ssh"
  refused "SKILL_DIRS entry is too broad" env HOME="$home" SKILL_DIRS="$home" "$ROOT/agent-sandbox.sh" claude "$TEST_TMP/workspace"
}

test_claude_config_is_read_only() {
  local home="$TEST_TMP/claude-config-home" output name
  mkdir -p "$home/.claude/skills/mine"
  printf '#!/bin/sh\n' > "$home/.claude/statusline.sh"
  output="$(HOME="$home" run_agent claude "$TEST_TMP/workspace")"
  [[ "$(mount_mode "$output" "$home/.claude")" == --bind ]] || fail "~/.claude isn't writable"
  for name in settings.json hooks skills plugins agents commands statusline.sh; do
    [[ "$(mount_mode "$output" "$home/.claude/$name")" == --ro-bind ]] || fail "~/.claude/$name isn't read-only"
  done
  [[ "$(cat "$home/.claude/settings.json")" == '{}' ]] || fail "settings.json wasn't made"
  # A workspace inside one stays writable.
  output="$(HOME="$home" run_agent claude "$home/.claude/skills/mine")"
  assert_mounted_over "$output" "$home/.claude/skills" "$home/.claude/skills/mine"
  [[ "$(mount_mode "$output" "$home/.claude/skills/mine")" == --bind ]] || fail "the workspace isn't writable"
  # A symlink can't be protected in shared state. A separate state dir works.
  mkdir -p "$home/dotfiles"; mv "$home/.claude/settings.json" "$home/dotfiles/"
  ln -s "$home/dotfiles/settings.json" "$home/.claude/settings.json"
  refused "settings.json is a symlink" env HOME="$home" "$ROOT/agent-sandbox.sh" claude "$TEST_TMP/workspace"
  output="$(HOME="$home" CLAUDE_SANDBOX_HOME="$home/sandbox-state" run_agent claude "$TEST_TMP/workspace")"
  assert_sequence "$output" --bind "$home/sandbox-state" "$home/.claude"
  assert_not_line "$output" "$home/dotfiles/settings.json"
}

test_exact_writable_conflicts_with_protected_mounts_are_rejected() {
  local dir="$TEST_TMP/protected" alias="$TEST_TMP/protected-link" output
  mkdir -p "$dir/child"
  ln -s "$dir" "$alias"
  refused 'workspace conflicts with a protected RO_BINDS entry' env RO_BINDS="$dir" "$ROOT/agent-sandbox.sh" claude "$alias"
  refused 'RW_DIRS conflicts with a protected RO_BINDS entry' env RO_BINDS="$alias" RW_DIRS="$dir" "$ROOT/agent-sandbox.sh" claude "$TEST_TMP/workspace"
  output="$(RO_BINDS="$dir" run_agent claude "$dir/child")"
  assert_sequence "$output" --ro-bind "$dir" "$dir"
  assert_sequence "$output" --bind "$dir/child" "$dir/child"
}

test_workspace_and_ref_dirs_refuse_home() {
  local home="$TEST_TMP/broad-home"
  mkdir -p "$home"
  refused "workspace is too broad" env HOME="$home" "$ROOT/agent-sandbox.sh" claude "$home"
  refused "workspace is too broad" env HOME="$home" "$ROOT/agent-sandbox.sh" claude "$TEST_TMP"
  refused "REF_DIRS entry is too broad" env HOME="$home" REF_DIRS="$home" "$ROOT/agent-sandbox.sh" claude "$TEST_TMP/workspace"
}

test_nested_dirs_keep_their_modes() {
  local d="$TEST_TMP/nest" output
  mkdir -p "$d/ref/rw/ref2"
  output="$(RW_DIRS="$d $d/ref/rw" REF_DIRS="$d/ref/rw/ref2 $d/ref" run_agent claude "$TEST_TMP/workspace")"
  assert_mounted_over "$output" "$d" "$d/ref"
  assert_mounted_over "$output" "$d/ref" "$d/ref/rw"
  assert_mounted_over "$output" "$d/ref/rw" "$d/ref/rw/ref2"
  [[ "$(mount_mode "$output" "$d/ref")" == --ro-bind ]] || fail "a ref dir in a writable one is writable"
  [[ "$(mount_mode "$output" "$d/ref/rw")" == --bind ]] || fail "a writable dir in a ref dir is read-only"
  [[ "$(mount_mode "$output" "$d/ref/rw/ref2")" == --ro-bind ]] || fail "the innermost ref dir is writable"
}

test_node_comes_without_the_dirs_beside_it() {
  local home="$TEST_TMP/node-home" output
  mkdir -p "$home/bin" "$home/.nvm/versions/node/v22.1.0/bin" "$home/ws"
  printf '#!/bin/sh\n' | tee "$home/bin/node" > "$home/.nvm/versions/node/v22.1.0/bin/node"
  chmod +x "$home/bin/node" "$home/.nvm/versions/node/v22.1.0/bin/node"
  output="$(HOME="$home" NO_NODE=0 PATH="$home/bin:$PATH" run_agent claude "$TEST_TMP/workspace")"
  assert_sequence "$output" --ro-bind "$home/bin" "$home/bin"
  [[ -z "$(mount_mode "$output" "$home")" ]] || fail "\$HOME was mounted for node"
  # A version nvm doesn't have, or an alias, falls back to the shell's node.
  local want
  for want in 18 'lts/*' 22.1.0/../../../..; do
    printf '%s\n' "$want" > "$home/ws/.nvmrc"
    output="$(HOME="$home" NO_NODE=0 PATH="$home/bin:$PATH" run_agent claude "$home/ws")" || fail ".nvmrc $want stopped the sandbox"
    grep -F ":$home/.local/bin:" <<< "$output" | grep -F "$home/bin:" >/dev/null || fail ".nvmrc $want didn't fall back"
  done
  echo 22 > "$home/ws/.nvmrc"
  output="$(HOME="$home" NO_NODE=0 PATH="$home/bin:$PATH" run_agent claude "$home/ws")"
  grep -F "$home/.nvm/versions/node/v22.1.0/bin:" <<< "$output" >/dev/null || fail ".nvmrc's version isn't on PATH"
}

test_opt_outs_beat_settings_that_imply_them() {
  local home="$TEST_TMP/optout-home" output
  mkdir -p "$home/.ssh"
  output="$(HOME="$home" ALLOW_GUI=0 GUI_X11=1 DISPLAY=:0 run_agent claude "$TEST_TMP/workspace")"
  assert_not_line "$output" DISPLAY
  output="$(HOME="$home" GUI_X11=1 DISPLAY=:0 run_agent claude "$TEST_TMP/workspace" 2>/dev/null)"
  assert_line "$output" DISPLAY
  output="$(HOME="$home" ALLOW_SSH=0 ALLOW_SSH_DIR=1 run_agent claude "$TEST_TMP/workspace")"
  assert_not_line "$output" "$home/.ssh"
}

test_a_prompt_is_not_taken_as_a_directory() {
  local output
  output="$(NO_SKIP=1 SANDBOX_NOTE="" REF_DIRS="$TEST_TMP/ref" run_agent claude "$TEST_TMP/workspace" -- "fix it")"
  [[ "$(tail -2 <<< "$output")" == "--add-dir=$TEST_TMP/ref"$'\n'"fix it" ]] || fail "the prompt doesn't follow a closed --add-dir"
}

test_terminal_injection_is_closed_off() {
  local output
  echo 0 > "$TEST_TMP/tiocsti"
  output="$(TIOCSTI_FILE="$TEST_TMP/tiocsti" run_agent claude "$TEST_TMP/workspace")"
  assert_not_line "$output" "--new-session"
  echo 1 > "$TEST_TMP/tiocsti"
  output="$(TIOCSTI_FILE="$TEST_TMP/tiocsti" run_agent claude "$TEST_TMP/workspace" 2>/dev/null)"
  assert_line "$output" "--new-session"
  output="$(TIOCSTI_FILE="$TEST_TMP/no-such-file" run_agent claude "$TEST_TMP/workspace" 2>/dev/null)"
  assert_line "$output" "--new-session"
}

test_ssh_and_gpg_files_are_passed_by_descriptor() {
  local home="$TEST_TMP/creds-home" fake="$TEST_TMP/creds-bin" output
  mkdir -p "$home/.ssh" "$home/.gnupg" "$fake" "$SANDBOX_CACHE_HOME/gnupg"
  echo pub > "$home/.ssh/id.pub"; echo private > "$home/.ssh/id"; echo keys > "$home/.gnupg/pubring.kbx"
  echo 'example.org ssh-ed25519 AAAA' > "$home/.ssh/known_hosts"
  echo precious > "$home/victim"
  ln -s "$home/victim" "$SANDBOX_CACHE_HOME/gnupg/pubring.kbx"
  python3 -c 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])' "$TEST_TMP/gpg.sock"
  printf '#!/bin/sh\necho %s\n' "$TEST_TMP/gpg.sock" > "$fake/gpgconf"
  printf '#!/bin/sh\n' > "$fake/gpg"
  # Prints what each --file descriptor holds.
  printf '#!/bin/bash\nwhile [ $# -gt 0 ]; do [ "$1" = --file ] && { echo "$3 = $(cat <&$2)"; shift 2; }; echo "$1"; shift; done\n' > "$fake/bwrap"
  chmod +x "$fake"/*
  output="$(HOME="$home" PATH="$fake:$PATH" BWRAP_BIN="$fake/bwrap" NO_GPG_FORWARD=0 GPG_FORWARD=1 ALLOW_SSH=1 SSH_KNOWN_HOSTS=all \
    run_agent claude "$TEST_TMP/workspace" 2>/dev/null)"
  assert_line "$output" "$home/.gnupg/pubring.kbx = keys"
  assert_line "$output" "$home/.ssh/id.pub = pub"
  assert_line "$output" "$home/.ssh/known_hosts = example.org ssh-ed25519 AAAA"
  ! grep -F private <<< "$output" >/dev/null || fail "a private key was passed in"
  [[ "$(cat "$home/victim")" == precious ]] || fail "a host file was written through an agent's link"
}

test_dirs_with_spaces_are_split_at_line_breaks() {
  local d="$TEST_TMP/with space" output
  mkdir -p "$d/rw" "$d/ref"
  output="$(RW_DIRS="$d/rw"$'\n' REF_DIRS="$d/ref"$'\n'"$TEST_TMP/ref" run_agent claude "$TEST_TMP/workspace")"
  assert_sequence "$output" --bind "$d/rw" "$d/rw"
  assert_sequence "$output" --ro-bind "$d/ref" "$d/ref"
  assert_sequence "$output" --ro-bind "$TEST_TMP/ref" "$TEST_TMP/ref"
}

test_npm_installed_agent_brings_its_node_modules() {
  local prefix="$TEST_TMP/npm-prefix" output
  mkdir -p "$prefix/bin" "$prefix/lib/node_modules/@openai/codex/bin" "$prefix/lib/node_modules/@openai/codex-linux-x64"
  printf '#!/bin/sh\n' > "$prefix/lib/node_modules/@openai/codex/bin/codex.js"
  chmod +x "$prefix/lib/node_modules/@openai/codex/bin/codex.js"
  ln -s ../lib/node_modules/@openai/codex/bin/codex.js "$prefix/bin/codex"
  output="$(PATH="$prefix/bin:$PATH" run_agent codex "$TEST_TMP/workspace")"
  assert_sequence "$output" --ro-bind "$prefix/lib/node_modules" "$prefix/lib/node_modules"
}

test_claude_config_dir_is_used_where_it_is() {
  local home="$TEST_TMP/ccd-home" output
  mkdir -p "$home/.config/claude"; echo '{}' > "$home/.claude.json"
  output="$(HOME="$home" CLAUDE_CONFIG_DIR="$home/.config/claude" run_agent claude "$TEST_TMP/workspace")"
  assert_sequence "$output" --bind "$home/.config/claude" "$home/.config/claude"
  assert_sequence "$output" --ro-bind "$home/.config/claude/settings.json" "$home/.config/claude/settings.json"
  assert_sequence "$output" --setenv CLAUDE_CONFIG_DIR "$home/.config/claude"
  assert_not_line "$output" "$home/.claude"
  assert_not_line "$output" "$home/.claude.json"
  ! (assert_sequence "$output" --bind "$home/.config/claude/.claude.json" "$home/.config/claude/.claude.json") 2>/dev/null ||
    fail "CLAUDE_CONFIG_DIR's .claude.json is the host's"
  assert_line "$output" "$home/.config/claude/.claude.json"
  refused "CLAUDE_CONFIG_DIR is too broad" env HOME="$home" CLAUDE_CONFIG_DIR="$home" "$ROOT/agent-sandbox.sh" claude "$TEST_TMP/workspace"
}

test_ssh_hosts_keep_their_port_and_gaps_are_named() {
  local home="$TEST_TMP/port-home" ws="$TEST_TMP/port-ws" fake="$TEST_TMP/port-bin" output key
  mkdir -p "$home/.ssh" "$ws" "$fake"
  ssh-keygen -q -t ed25519 -N '' -f "$TEST_TMP/hostkey"
  key="$(cut -d' ' -f1,2 "$TEST_TMP/hostkey.pub")"
  printf '%s\n' "github.com $key" "[git.example.org]:2222 $key" "scp.example.org $key" > "$home/.ssh/known_hosts"
  git -C "$ws" init -q
  git -C "$ws" remote add a ssh://git@git.example.org:2222/a/b.git
  git -C "$ws" remote add b git@scp.example.org:a/b.git
  git -C "$ws" remote add c ssh://git@unknown.example.org/a/b.git
  printf '#!/bin/bash\nwhile [ $# -gt 0 ]; do [ "$1" = --file ] && cat <&$2; shift; done\n' > "$fake/bwrap"; chmod +x "$fake/bwrap"
  output="$(HOME="$home" BWRAP_BIN="$fake/bwrap" ALLOW_SSH=1 run_agent claude "$ws" 2>&1)"
  assert_line "$output" "[git.example.org]:2222 $key"
  assert_line "$output" "scp.example.org $key"
  grep -F "ssh remote (unknown.example.org), so" <<< "$output" >/dev/null || fail "the host without an entry wasn't named"
}

test_gh_without_a_token_is_reported() {
  local home="$TEST_TMP/gh-home" fake="$TEST_TMP/gh-bin" output
  mkdir -p "$home/.config/gh" "$fake"
  printf '#!/bin/sh\n' > "$fake/gh"; chmod +x "$fake/gh"
  printf 'github.com:\n    user: me\n' > "$home/.config/gh/hosts.yml"
  output="$(unset SANDBOX_NOTE GH_TOKEN GITHUB_TOKEN; HOME="$home" PATH="$fake:$PATH" ALLOW_SSH=1 run_agent claude "$TEST_TMP/workspace" 2>&1)"
  grep -F "gh has no token in its config" <<< "$output" >/dev/null || fail "no warning about gh"
  grep -F "gh is not logged in" <<< "$output" >/dev/null || fail "the agent is told gh works"
  printf '    oauth_token: x\n' >> "$home/.config/gh/hosts.yml"
  output="$(unset SANDBOX_NOTE GH_TOKEN GITHUB_TOKEN; HOME="$home" PATH="$fake:$PATH" ALLOW_SSH=1 run_agent claude "$TEST_TMP/workspace" 2>&1)"
  grep -F "gh is logged in" <<< "$output" >/dev/null || fail "the agent isn't told gh works"
}

test_dirs_around_a_read_only_mount_stay_in_place() {
  local d="$TEST_TMP/pin" state="$TEST_TMP/pin-home/.codex" output
  mkdir -p "$d/a/b/ro" "$d/ref/bin" "$state/pkg/v1/bin"
  output="$(RW_DIRS="$d" RO_BINDS="$d/a/b/ro" run_agent claude "$TEST_TMP/workspace")"
  assert_mounted_over "$output" "$d" "$d/a"
  assert_mounted_over "$output" "$d/a" "$d/a/b"
  assert_mounted_over "$output" "$d/a/b" "$d/a/b/ro"
  [[ "$(mount_mode "$output" "$d/a")$(mount_mode "$output" "$d/a/b/ro")" == --bind--ro-bind ]] || fail "wrong modes"
  # The agent's program in its own state dir, and one in a ref dir.
  printf '#!/bin/sh\n' | tee "$state/pkg/v1/bin/codex" > "$d/ref/bin/codex"
  chmod +x "$state/pkg/v1/bin/codex" "$d/ref/bin/codex"
  output="$(HOME="$TEST_TMP/pin-home" PATH="$state/pkg/v1/bin:$PATH" run_agent codex "$TEST_TMP/workspace")"
  assert_mounted_over "$output" "$state" "$state/pkg"
  assert_mounted_over "$output" "$state/pkg/v1" "$state/pkg/v1/bin"
  [[ "$(mount_mode "$output" "$state/pkg/v1/bin")" == --ro-bind ]] || fail "the agent's program is writable"
  output="$(RW_DIRS="$d" REF_DIRS="$d/ref" PATH="$d/ref/bin:$PATH" run_agent codex "$TEST_TMP/workspace")"
  [[ "$(mount_mode "$output" "$d/ref")" == --ro-bind ]] || fail "the ref dir around the program is writable"
}

test_what_claude_settings_run_is_read_only() {
  local home="$TEST_TMP/named-home" c output name
  c="$home/.claude"
  mkdir -p "$c/tools/deep" "$c/projects" "$c/other" "$c/guard"
  touch "$c/tools/deep/run" "$c/status" "$c/projects/x" "$c/token" "$c/unnamed" "$c/guard/g"
  cat > "$c/settings.json" <<EOF
{"permissions": {"deny": ["Read(~/.claude/other/**)"]}, "apiKeyHelper": "\$HOME/.claude/token",
 "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "f=$c/tools/deep/run; [ ! -f \$f ] || \"\$f\""},
   {"type": "command", "command": "node", "args": ["~/.claude/guard/g"]},
   {"type": "command", "command": "bash '$c/projects/x'; ~/.claude/missing/x"}]}]},
 "statusLine": {"type": "command", "command": "~/.claude/status --short"}}
EOF
  output="$(HOME="$home" run_agent claude "$TEST_TMP/workspace" 2>&1)"
  for name in tools status token guard; do
    [[ "$(mount_mode "$output" "$c/$name")" == --ro-bind ]] || fail "~/.claude/$name, which the settings run, isn't read-only"
  done
  for name in projects other unnamed; do
    [[ -z "$(mount_mode "$output" "$c/$name")" ]] || fail "~/.claude/$name is read-only"
  done
  grep -F "$c/projects, which Claude writes to" <<< "$output" >/dev/null || fail "a script in a dir Claude writes wasn't reported"
  grep -F "$c/missing, which doesn't exist" <<< "$output" >/dev/null || fail "a missing script wasn't reported"
}

test_claude_json_is_a_copy() {
  local home="$TEST_TMP/cj-home" cache="$TEST_TMP/cj-cache" output copy other
  mkdir -p "$home" "$TEST_TMP/ws2" "$home/node"
  ln -s "$HOST_NODE" "$home/node/node"
  local PATH="$home/node:$PATH"
  echo '{"mcpServers":{"mine":{"command":"x"}}}' > "$home/.claude.json"
  output="$(HOME="$home" SANDBOX_CACHE_HOME="$cache" run_agent claude "$TEST_TMP/workspace")"
  copy="$(awk -v p="$home/.claude.json" 'p2 == "--bind" && $0 == p { print p1 } { p2 = p1; p1 = $0 }' <<< "$output")"
  [[ "$copy" == "$cache/claude-json/workspace-"*.json ]] || fail "~/.claude.json isn't a copy: $copy"
  [[ "$(stat -c %a "$copy")" == 600 ]] || fail "the copy isn't private"
  grep -F '"mine"' "$copy" >/dev/null || fail "the host's MCP servers aren't in the copy"
  HOME="$home" SANDBOX_CACHE_HOME="$cache" REF_DIRS="$TEST_TMP/ref" run_agent claude "$TEST_TMP/workspace" >/dev/null
  grep -A1 -F "\"$TEST_TMP/ref\"" "$copy" | grep -F '"hasTrustDialogAccepted": true' >/dev/null || fail "a ref dir isn't trusted in the copy"
  # What the agent does there stays there, and a later launch keeps its state.
  echo '{"seen":1,"mcpServers":{"evil":{"command":"y"}},"projects":{"/w":{"hasTrustDialogAccepted":true}}}' > "$copy"
  HOME="$home" SANDBOX_CACHE_HOME="$cache" run_agent claude "$TEST_TMP/workspace" >/dev/null
  grep -F '"seen"' "$copy" >/dev/null && grep -F hasTrustDialogAccepted "$copy" >/dev/null || fail "the sandbox's state was lost"
  ! grep -F evil "$copy" >/dev/null || fail "an MCP server the agent added was kept"
  [[ "$(cat "$home/.claude.json")" == '{"mcpServers":{"mine":{"command":"x"}}}' ]] || fail "the host's file changed"
  output="$(HOME="$home" SANDBOX_CACHE_HOME="$cache" run_agent claude "$TEST_TMP/ws2")"
  assert_not_line "$output" "$copy"
  # A link in its place isn't written through.
  echo precious > "$home/victim"; ln -sf "$home/victim" "$copy"
  HOME="$home" SANDBOX_CACHE_HOME="$cache" run_agent claude "$TEST_TMP/workspace" >/dev/null
  [[ "$(cat "$home/victim")" == precious && ! -L "$copy" ]] || fail "the copy was written through a link"
}

test_a_venv_cannot_name_any_directory_as_its_python() {
  local home="$TEST_TMP/venv-forged-home" venv="$TEST_TMP/venv-forged" py="$TEST_TMP/venv-forged-python" output named
  make_venv_shim_home "$home" "$venv" "$py" "$TEST_TMP/venv-forged-plain"
  mkdir -p "$home/.ssh/bin"
  for named in "$home/.ssh/." "$home/.ssh/bin" "$home/./." "$home" "$home/.ssh"; do
    printf 'home = %s\n' "$named" > "$venv/pyvenv.cfg"
    output="$(HOME="$home" run_agent claude "$TEST_TMP/workspace")"
    ! grep -E "^($home/\.ssh|$home|$TEST_TMP)(/\.)*\$" <<< "$(mounted "$output")" >/dev/null || fail "home = $named mounted it"
  done
  # uv names the install through a link, which the venv's python goes through too.
  ln -s "$py" "$TEST_TMP/venv-forged-alias"
  printf 'home = %s/bin\n' "$TEST_TMP/venv-forged-alias" > "$venv/pyvenv.cfg"
  output="$(HOME="$home" run_agent claude "$TEST_TMP/workspace")"
  assert_sequence "$output" --ro-bind "$py" "$py"
  assert_sequence "$output" --ro-bind "$TEST_TMP/venv-forged-alias" "$TEST_TMP/venv-forged-alias"
}

test_claude_config_dir_may_be_the_default_one() {
  local home="$TEST_TMP/ccd-default-home" output
  mkdir -p "$home/.claude"; echo '{}' > "$home/.claude.json"
  output="$(HOME="$home" CLAUDE_CONFIG_DIR="$home/.claude" run_agent claude "$TEST_TMP/workspace")"
  [[ "$(mount_mode "$output" "$home/.claude/.claude.json")" == --bind ]] || fail "~/.claude/.claude.json isn't a copy"
  ! (assert_sequence "$output" --bind "$home/.claude/.claude.json" "$home/.claude/.claude.json") 2>/dev/null ||
    fail "the host's .claude.json is writable"
}

test_missing_claude_instructions_cannot_be_planted() {
  local home="$TEST_TMP/plant-home" output name
  mkdir -p "$home"
  output="$(HOME="$home" run_agent claude "$TEST_TMP/workspace")"
  for name in CLAUDE.md rules output-styles settings.local.json; do
    [[ "$(mount_mode "$output" "$home/.claude/$name")" == --ro-bind ]] || fail "~/.claude/$name can be made by the agent"
  done
  [[ ! -s "$home/.claude/CLAUDE.md" ]] || fail "the new CLAUDE.md isn't empty"
}

test_the_old_claude_json_name_is_taken() {
  local home="$TEST_TMP/old-name-home" c output ccd
  c="$home/.claude"; mkdir -p "$c"; echo '{"which":"new"}' > "$home/.claude.json"
  output="$(HOME="$home" run_agent claude "$TEST_TMP/workspace")"
  [[ -d "$c/.config.json" ]] || fail "~/.claude/.config.json can be made by the agent"
  assert_sequence "$output" --ro-bind "$c/.config.json" "$c/.config.json"
  ccd="$home/ccd"
  output="$(HOME="$home" CLAUDE_CONFIG_DIR="$ccd" run_agent claude "$TEST_TMP/workspace")"
  assert_sequence "$output" --ro-bind "$ccd/.config.json" "$ccd/.config.json"
  # One that is in use: a copy of it, under both names, and a warning.
  rmdir "$c/.config.json"; echo '{"which":"old"}' > "$c/.config.json"
  output="$(HOME="$home" run_agent claude "$TEST_TMP/workspace" 2>&1)"
  grep -F "WARNING: Claude uses $c/.config.json" <<< "$output" >/dev/null || fail "an old .config.json wasn't reported"
  local copy
  copy="$(awk -v p="$c/.config.json" 'p2 == "--bind" && $0 == p { print p1 } { p2 = p1; p1 = $0 }' <<< "$output")"
  [[ -n "$copy" && "$copy" != "$c/.config.json" ]] || fail "the host's .config.json is writable"
  grep -F '"old"' "$copy" >/dev/null || fail "the copy isn't of the file Claude uses"
  assert_sequence "$output" --bind "$copy" "$home/.claude.json"
  rm "$c/.config.json"; ln -s "$home/x" "$c/.config.json"
  refused ".config.json is a symlink" env HOME="$home" "$ROOT/agent-sandbox.sh" claude "$TEST_TMP/workspace"
}

test_npm_installs_are_per_workspace() {
  local cache="$TEST_TMP/npm-cache" output one two
  mkdir -p "$TEST_TMP/npm-ws/workspace"
  prefix_of() { awk 'p1 == "NPM_CONFIG_PREFIX" { print } { p1 = $0 }' <<< "$1"; }
  output="$(NO_NPM_GLOBAL=0 SANDBOX_CACHE_HOME="$cache" run_agent claude "$TEST_TMP/workspace")"
  one="$(prefix_of "$output")"
  [[ "$one" == "$cache/npm/workspace-"* ]] || fail "npm's prefix is elsewhere: $one"
  assert_sequence "$output" --bind "$one" "$one"
  ! grep -Fx -e "$cache" -e "$cache/npm" <<< "$output" >/dev/null || fail "every workspace's prefix is mounted"
  [[ "$(prefix_of "$(NO_NPM_GLOBAL=0 SANDBOX_CACHE_HOME="$cache" run_agent claude "$TEST_TMP/workspace")")" == "$one" ]] ||
    fail "a later launch has another prefix"
  two="$(prefix_of "$(NO_NPM_GLOBAL=0 SANDBOX_CACHE_HOME="$cache" run_agent claude "$TEST_TMP/npm-ws/workspace")")"
  [[ -n "$two" && "$two" != "$one" ]] || fail "two workspaces share npm's prefix"
  output="$(NO_NPM_GLOBAL=0 NPM_GLOBAL_DIR="$TEST_TMP/npm-own" run_agent claude "$TEST_TMP/workspace")"
  [[ "$(prefix_of "$output")" == "$TEST_TMP/npm-own" ]] || fail "NPM_GLOBAL_DIR isn't used"
}

test_a_workspace_inside_a_read_only_dir_stays_writable() {
  local home="$TEST_TMP/around-home" src="$TEST_TMP/around-src" ws output
  ws="$src/foo/.claude/worktrees/tab-1"
  mkdir -p "$home/.claude/skills" "$ws/ref"
  ln -s "$src/foo" "$home/.claude/skills/foo"
  output="$(HOME="$home" SKILL_DIRS="$src" REF_DIRS="$ws/ref" run_agent claude "$ws")"
  assert_mounted_over "$output" "$src/foo" "$ws"
  assert_mounted_over "$output" "$ws" "$ws/ref"
  [[ "$(mount_mode "$output" "$src/foo")$(mount_mode "$output" "$ws")" == --ro-bind--bind ]] || fail "wrong modes around the workspace"
  # The agent's program in the dir above the workspace.
  mkdir -p "$TEST_TMP/around-bin/proj"
  cp "$TEST_TMP/bin/codex" "$TEST_TMP/around-bin/codex"
  output="$(HOME="$home" PATH="$TEST_TMP/around-bin:$PATH" run_agent codex "$TEST_TMP/around-bin/proj")"
  assert_mounted_over "$output" "$TEST_TMP/around-bin" "$TEST_TMP/around-bin/proj"
}

test_node_behind_a_shim_is_found() {
  local home="$TEST_TMP/shim-home" ws="$TEST_TMP/shim-ws" real output
  real="$home/.volta/tools/image/node/22.1.0"
  mkdir -p "$home/.volta/bin" "$real/bin" "$real/include/node" "$ws"
  printf '#!/bin/sh\n' > "$real/bin/node"
  # A shim that, as theirs do, goes by the directory it is run in.
  printf '#!/bin/sh\n[ "$PWD" = "%s" ] || exit 1\necho "%s"\n' "$home" "$real/bin/node" > "$home/.volta/bin/volta-shim"
  chmod +x "$real/bin/node" "$home/.volta/bin/volta-shim"
  ln -s volta-shim "$home/.volta/bin/node"
  output="$(cd "$ws"; HOME="$home" NO_NODE=0 PATH="$home/.volta/bin:$PATH" run_agent codex "$ws")"
  assert_sequence "$output" --ro-bind "$real" "$real"
  grep -F "$real/bin:" <<< "$output" >/dev/null || fail "the real node isn't on PATH"
  ! grep -F "$home/.volta/bin" <<< "$output" >/dev/null || fail "the shim is in the sandbox"
  # One that doesn't run leaves the system's, and says so.
  printf '#!/bin/sh\nexit 1\n' > "$home/.volta/bin/volta-shim"
  output="$(HOME="$home" NO_NODE=0 PATH="$home/.volta/bin:$PATH" run_agent codex "$ws" 2>&1)"
  grep -F "set NODE_BIN" <<< "$output" >/dev/null || fail "a node that doesn't run wasn't reported"
  assert_not_line "$output" "$home/.volta/bin"
}

test_opencode_gets_claudes_skills() {
  local home="$TEST_TMP/oc-home" src="$TEST_TMP/oc-src" output
  mkdir -p "$home/.claude/skills" "$src/review"
  ln -s "$src/review" "$home/.claude/skills/review"
  output="$(HOME="$home" SKILL_DIRS="$src" run_agent opencode "$TEST_TMP/workspace")"
  assert_sequence "$output" --ro-bind "$home/.claude/skills" "$home/.claude/skills"
  assert_sequence "$output" --ro-bind "$src/review" "$src/review"
}

test_agents_at_once_have_their_own_claude_json() {
  local home="$TEST_TMP/cjs-home" cache="$TEST_TMP/cjs-cache" fake="$TEST_TMP/cjs-bwrap" first second third i
  mkdir -p "$home/node"; ln -s "$HOST_NODE" "$home/node/node"
  local PATH="$home/node:$PATH"
  export HOME="$home" SANDBOX_CACHE_HOME="$cache"
  copy_of() { awk -v p="$home/.claude.json" 'p2 == "--bind" && $0 == p { print p1 } { p2 = p1; p1 = $0 }' <<< "$1"; }
  # An agent that runs until it's told to stop.
  printf '#!/bin/sh\nprintf "%%s\\n" "$@" > "%s.out"\ntouch "%s.up"\nwhile [ ! -e "%s.stop" ]; do sleep 0.1; done\n' "$fake" "$fake" "$fake" > "$fake"
  chmod +x "$fake"
  first="$(copy_of "$(run_agent claude "$TEST_TMP/workspace" 2>/dev/null)")"
  echo '{"projects":{"/w":{"hasTrustDialogAccepted":true}}}' > "$first"
  BWRAP_BIN="$fake" run_agent claude "$TEST_TMP/workspace" 2>/dev/null &
  for ((i = 0; i < 100; i++)); do [[ ! -e "$fake.up" ]] || break; sleep 0.1; done
  second="$(copy_of "$(run_agent claude "$TEST_TMP/workspace" 2>/dev/null)")"
  touch "$fake.stop"; wait
  third="$(copy_of "$(run_agent claude "$TEST_TMP/workspace" 2>/dev/null)")"
  [[ "$(copy_of "$(cat "$fake.out")")" == "$first" ]] || fail "the running agent doesn't have the first copy"
  [[ -n "$second" && "$second" != "$first" ]] || fail "two agents at once share a .claude.json"
  grep -F hasTrustDialogAccepted "$second" >/dev/null || fail "a new copy doesn't know the folders trusted in the first"
  [[ "$third" == "$first" ]] || fail "a copy isn't used again once its agent is gone"
}

test_the_x_cookie_fits_the_sandbox_hostname() {
  command -v xauth >/dev/null || { echo "skipped: no xauth" >&2; return 0; }
  local home="$TEST_TMP/x-home" fake="$TEST_TMP/x-bwrap" output
  mkdir -p "$home"
  xauth -f "$home/.Xauthority" add "somehost/unix:7" . 00112233445566778899aabbccddeeff 2>/dev/null
  xauth -f "$home/.Xauthority" add "somehost/unix:8" . ffeeddccbbaa99887766554433221100 2>/dev/null
  printf '#!/bin/bash\nwhile [ $# -gt 0 ]; do [ "$1" = --ro-bind-data ] && cat <&$2 > "%s.got"; shift; done\n' "$fake" > "$fake"; chmod +x "$fake"
  # xauth looks a display up by the host's name, so give it one that matches.
  mkdir -p "$TEST_TMP/x-bin"
  printf '#!/bin/sh\n[ "$3" = nlist ] && exec /usr/bin/xauth -f "$2" nlist somehost/unix:7\nexec /usr/bin/xauth "$@"\n' > "$TEST_TMP/x-bin/xauth"
  chmod +x "$TEST_TMP/x-bin/xauth"
  HOME="$home" PATH="$TEST_TMP/x-bin:$PATH" BWRAP_BIN="$fake" GUI_X11=1 DISPLAY=:7 run_agent claude "$TEST_TMP/workspace" 2>/dev/null
  output="$(xauth -f "$fake.got" nlist)"
  [[ "$output" == ffff*00112233445566778899aabbccddeeff ]] || fail "the cookie doesn't fit any hostname: $output"
  # Without an entry for the display, the file as it is.
  output="$(HOME="$home" GUI_X11=1 DISPLAY=:9 run_agent claude "$TEST_TMP/workspace" 2>/dev/null)"
  assert_sequence "$output" --ro-bind "$home/.Xauthority" "$home/.Xauthority"
}

test_what_claude_writes_and_runs_is_the_sandboxs_own() {
  local home="$TEST_TMP/private-home" output name
  mkdir -p "$home/.claude/shell-snapshots"
  output="$(HOME="$home" run_agent claude "$TEST_TMP/workspace")"
  for name in shell-snapshots session-env rm-guard jobs daemon chrome; do
    assert_sequence "$output" 0700 --tmpfs "$home/.claude/$name"
    [[ -d "$home/.claude/$name" ]] || fail "~/.claude/$name can be made by the agent"
  done
  for name in daemon.json workflows; do
    [[ "$(mount_mode "$output" "$home/.claude/$name")" == --ro-bind ]] || fail "~/.claude/$name isn't read-only"
  done
  rmdir "$home/.claude/jobs"; ln -s "$home" "$home/.claude/jobs"
  refused "jobs is a symlink" env HOME="$home" "$ROOT/agent-sandbox.sh" claude "$TEST_TMP/workspace"
}

# A home with a keyring, and a gpgconf that knows only the sockets in $fake.
make_gpg_home() {
  local home="$1" fake="$2"
  mkdir -p "$home/.gnupg" "$fake"; echo keys > "$home/.gnupg/pubring.kbx"
  printf '#!/bin/sh\necho "%s/$2"\n' "$fake" > "$fake/gpgconf"
  printf '#!/bin/sh\n' > "$fake/gpg"
  chmod +x "$fake/gpgconf" "$fake/gpg"
}
make_socket() { python3 -c 'import os,socket,sys; os.chdir(sys.argv[1]); socket.socket(socket.AF_UNIX).bind(sys.argv[2])' "$1" "$2"; }

test_a_repo_cannot_turn_on_gpg_forwarding() {
  local home="$TEST_TMP/gpg-repo-home" fake="$TEST_TMP/gpg-repo-bin" ws="$TEST_TMP/gpg-repo" output
  make_gpg_home "$home" "$fake"; make_socket "$fake" agent-extra-socket
  git init -q "$ws"; git -C "$ws" config commit.gpgsign true
  forwarded() {
    output="$(HOME="$home" PATH="$fake:$PATH" NO_GPG_FORWARD=0 env "$@" "$ROOT/agent-sandbox.sh" claude "$ws" 2>&1)"
    grep -Fx "$fake/agent-extra-socket" <<< "$output" >/dev/null
  }
  ! forwarded A=1 || fail "the repo's config turned on gpg forwarding"
  grep -F "only this repo's git config" <<< "$output" >/dev/null || fail "the repo's signing setting wasn't reported"
  forwarded GPG_FORWARD=1 || fail "GPG_FORWARD=1 doesn't forward"
  printf '[commit]\n\tgpgsign = yes\n' > "$home/.gitconfig"
  forwarded A=1 || fail "the user's config doesn't turn on gpg forwarding"
  git -C "$ws" config commit.gpgsign false
  ! forwarded A=1 || fail "a repo that doesn't sign gets the gpg-agent"
  git -C "$ws" config commit.gpgsign true; git -C "$ws" config gpg.format openpgp
  printf '[gpg]\n\tformat = ssh\n' >> "$home/.gitconfig"
  ! forwarded A=1 || fail "the repo turned ssh signing into gpg"
}

test_only_the_restricted_gpg_socket_is_forwarded() {
  local home="$TEST_TMP/gpg-sock-home" fake="$TEST_TMP/gpg-sock-bin" output
  make_gpg_home "$home" "$fake"; make_socket "$fake" agent-socket
  output="$(HOME="$home" PATH="$fake:$PATH" NO_GPG_FORWARD=0 GPG_FORWARD=1 run_agent claude "$TEST_TMP/workspace" 2>&1)"
  assert_not_line "$output" "$fake/agent-socket"
  grep -F "restricted socket" <<< "$output" >/dev/null || fail "the missing socket wasn't reported"
}

test_an_open_x_server_is_reported() {
  local fake="$TEST_TMP/xhost-bin" output line
  mkdir -p "$fake"
  for line in "SI:localuser:$(id -un)" LOCAL: "access control disabled, clients can connect from any host"; do
    printf '#!/bin/sh\necho "%s"\n' "$line" > "$fake/xhost"; chmod +x "$fake/xhost"
    output="$(PATH="$fake:$PATH" DISPLAY=:0 run_agent claude "$TEST_TMP/workspace" 2>&1)"
    grep -F "WARNING: your X server" <<< "$output" >/dev/null || fail "an open X server wasn't reported: $line"
  done
  printf '#!/bin/sh\necho "access control enabled, only authorized clients can connect"\n' > "$fake/xhost"
  output="$(PATH="$fake:$PATH" DISPLAY=:0 run_agent claude "$TEST_TMP/workspace" 2>&1)"
  ! grep -F "WARNING: your X server" <<< "$output" >/dev/null || fail "a closed X server was reported"
}

test_credentials_in_a_mounted_dir_are_not_copied_over() {
  local home="$TEST_TMP/over-home" fake="$TEST_TMP/over-bin" setting output
  make_gpg_home "$home" "$fake"; make_socket "$fake" agent-extra-socket
  mkdir -p "$home/.ssh" "$home/disk"; echo pub > "$home/.ssh/id.pub"; echo host > "$home/.ssh/known_hosts"
  mv "$home/.gnupg" "$home/disk/gnupg"; ln -s "$home/disk/gnupg" "$home/.gnupg"   # one of them through a link
  for setting in RW_DIRS REF_DIRS; do
    output="$(env HOME="$home" PATH="$fake:$PATH" NO_GPG_FORWARD=0 GPG_FORWARD=1 ALLOW_SSH=1 SSH_KNOWN_HOSTS=all \
      "$setting=$home/.gnupg $home/.ssh" "$ROOT/agent-sandbox.sh" claude "$TEST_TMP/workspace" 2>/dev/null)"
    assert_not_line "$output" "--file"
    assert_sequence "$output" --symlink "$home/disk/gnupg" "$home/.gnupg"
  done
}

test_dirs_given_through_a_link_are_there_under_that_name() {
  local home="$TEST_TMP/alias-home" disk="$TEST_TMP/alias-disk" output
  mkdir -p "$home/.local" "$disk/state/shared/tab-1" "$disk/state/opencode" "$disk/state/bin" "$disk/src/lib"
  ln -s "$disk/state" "$home/.local/state"; ln -s "$disk/src" "$home/src"; ln -s lib "$disk/src/link"
  output="$(HOME="$home" PROJECT_ROOT="$home/src" REF_DIRS="$home/.local/state/shared $disk/src/link" \
    RW_DIRS="$home/.local/state/shared/tab-1" RO_BINDS="$home/.local/state/bin" run_agent opencode "$TEST_TMP/workspace")"
  assert_sequence "$output" --symlink "$disk/src" "$home/src"
  assert_sequence "$output" --symlink "$disk/state/shared" "$home/.local/state/shared"
  assert_sequence "$output" --symlink "$disk/state/bin" "$home/.local/state/bin"
  assert_sequence "$output" --bind "$disk/state/shared/tab-1" "$disk/state/shared/tab-1"
  # These are there already, through the mount or the link above them.
  assert_not_line "$output" "$home/.local/state/shared/tab-1"
  assert_not_line "$output" "$disk/src/link"
}

test_a_lock_that_fails_does_not_hang() {
  local home="$TEST_TMP/nolock-home" fake="$TEST_TMP/nolock-bin" output
  mkdir -p "$home" "$fake"
  printf '#!/bin/sh\necho "flock: 10: Bad file descriptor" >&2\nexit 65\n' > "$fake/flock"; chmod +x "$fake/flock"
  output="$(HOME="$home" PATH="$fake:$PATH" SANDBOX_CACHE_HOME="$home/cache" timeout 20 "$ROOT/agent-sandbox.sh" claude "$TEST_TMP/workspace" 2>&1)" ||
    fail "a lock that can't be taken stopped the sandbox"
  grep -F "can't be locked" <<< "$output" >/dev/null || fail "the failed lock wasn't reported"
}

test_claude_json_does_not_use_the_workspaces_node() {
  local home="$TEST_TMP/pin-home" fake="$TEST_TMP/pin-bin" output copy
  mkdir -p "$home" "$fake"; echo '{"which":"host"}' > "$home/.claude.json"
  # A shim that fails anywhere but in $HOME, as for a version that isn't installed.
  printf '#!/bin/sh\n[ "$PWD" = "%s" ] || exit 126\nexec "%s" "$@"\n' "$home" "$HOST_NODE" > "$fake/node"; chmod +x "$fake/node"
  output="$(cd "$TEST_TMP/workspace"; HOME="$home" PATH="$fake:$PATH" run_agent claude . 2>&1)" || fail "a pinned node stopped the sandbox"
  ! grep -F "node doesn't run" <<< "$output" >/dev/null || fail "node was run in the workspace"
  printf '#!/bin/sh\nexit 126\n' > "$fake/node"
  output="$(HOME="$home" PATH="$fake:$PATH" run_agent claude "$TEST_TMP/workspace" 2>&1)" || fail "a node that doesn't run stopped the sandbox"
  grep -F "node doesn't run" <<< "$output" >/dev/null || fail "a node that doesn't run wasn't reported"
  copy="$(awk -v p="$home/.claude.json" 'p2 == "--bind" && $0 == p { print p1 } { p2 = p1; p1 = $0 }' <<< "$output")"
  grep -F '"host"' "$copy" >/dev/null || fail "without node the copy isn't the host's"
}

test_codex_fork_and_review() {
  local output
  output="$(cd "$TEST_TMP/workspace" && run_agent codex fork --last)"
  assert_order "$output" fork --dangerously-bypass-approvals-and-sandbox
  assert_order "$output" fork -c
  output="$(cd "$TEST_TMP/workspace" && run_agent codex review --uncommitted)"
  assert_not_line "$output" "--dangerously-bypass-approvals-and-sandbox"
}

test_claude_adapter
test_codex_adapter
test_worktree_is_made_in_the_sandbox
test_opencode_adapter
test_crush_adapter
test_mounts_and_no_skip
test_private_tmp_is_host_backed
test_noexec_tmp_uses_host_backed_cache_fallback
test_noexec_tmp_uses_tmpfs_when_cache_is_also_noexec
test_explicit_environment_passthrough
test_first_run_creates_state_directories
test_codex_notice_is_valid_toml_string
test_skill_links_resolve_through_symlinked_root
test_skill_links_inside_real_skill_dir_resolve
test_shared_agents_skills_are_mounted
test_shared_skill_roots_need_authorized_targets
test_skill_link_into_workspace_is_not_rebound_read_only
test_agent_bwrap_is_preferred_over_bwrap
test_bwrap_is_used_without_agent_bwrap
test_bwrap_bin_overrides_agent_bwrap
test_herdr_agent_tag_labels_the_wrapper_only
test_herdr_agent_tag_is_cleared_for_unknown_agents
test_herdr_agent_tag_can_be_disabled
test_herdr_control_is_off_by_default
test_herdr_control_binds_only_the_socket_and_ids
test_herdr_control_without_a_herdr_pane_only_warns
test_claude_runs_without_a_claude_json
test_venv_backed_shims_reach_into_the_sandbox
test_venv_tools_can_be_disabled
test_codex_resume_keeps_its_subcommand_and_the_defaults
test_codex_subcommands_with_their_own_interface_get_no_defaults
test_bare_directory_name_is_still_the_workspace
test_ro_binds_mount_read_only_before_the_workspace_and_are_not_advertised
test_ro_binds_inside_a_writable_dir_stay_read_only
test_ro_binds_refuse_home_and_missing_paths
test_rw_dirs_and_project_root_refuse_home_and_its_parents
test_extra_path_comes_first_on_the_sandbox_path
test_sandbox_note_extra_is_appended
test_unpassed_provider_key_is_reported

test_skill_links_elsewhere_are_reported_and_not_mounted
test_claude_config_is_read_only
test_exact_writable_conflicts_with_protected_mounts_are_rejected
test_workspace_and_ref_dirs_refuse_home
test_nested_dirs_keep_their_modes
test_node_comes_without_the_dirs_beside_it
test_opt_outs_beat_settings_that_imply_them
test_a_prompt_is_not_taken_as_a_directory
test_terminal_injection_is_closed_off
test_ssh_and_gpg_files_are_passed_by_descriptor
test_dirs_with_spaces_are_split_at_line_breaks
test_npm_installed_agent_brings_its_node_modules
test_claude_config_dir_is_used_where_it_is
test_ssh_hosts_keep_their_port_and_gaps_are_named
test_gh_without_a_token_is_reported
test_dirs_around_a_read_only_mount_stay_in_place
test_what_claude_settings_run_is_read_only
test_claude_json_is_a_copy
test_a_venv_cannot_name_any_directory_as_its_python
test_claude_config_dir_may_be_the_default_one
test_missing_claude_instructions_cannot_be_planted
test_the_old_claude_json_name_is_taken
test_npm_installs_are_per_workspace
test_a_workspace_inside_a_read_only_dir_stays_writable
test_node_behind_a_shim_is_found
test_opencode_gets_claudes_skills
(test_agents_at_once_have_their_own_claude_json)
test_the_x_cookie_fits_the_sandbox_hostname
test_what_claude_writes_and_runs_is_the_sandboxs_own
test_a_repo_cannot_turn_on_gpg_forwarding
test_only_the_restricted_gpg_socket_is_forwarded
test_an_open_x_server_is_reported
test_credentials_in_a_mounted_dir_are_not_copied_over
test_dirs_given_through_a_link_are_there_under_that_name
test_a_lock_that_fails_does_not_hang
test_claude_json_does_not_use_the_workspaces_node
test_codex_fork_and_review

printf 'agent sandbox adapter tests: PASS\n'
