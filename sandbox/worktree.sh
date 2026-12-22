# sh -c "$(cat worktree.sh)" sh NAME COMMAND [ARGS...]
#
# Run COMMAND in the git worktree .claude/worktrees/NAME of the checkout this
# starts in, made as Claude makes its own if it isn't there. The backends run
# this in the sandbox (SANDBOX_WORKTREE): on the host, git would run the hooks
# and filters an agent can set in the repo, and follow a link it put there.
name=$1
shift
dir=$PWD/.claude/worktrees/$name
if [ ! -e "$dir/.git" ]; then
    if git show-ref --verify --quiet "refs/heads/worktree-$name"; then
        git worktree add --quiet "$dir" "worktree-$name"
    else
        base=$(git rev-parse --verify --quiet origin/HEAD) || base=HEAD
        git worktree add --quiet -b "worktree-$name" "$dir" "$base"
    fi || {
        # A post-checkout hook that fails leaves the worktree there.
        [ -e "$dir/.git" ] || exit 1
        echo "git made the worktree $name, but reported an error" >&2
    }
fi
cd "$dir" || exit 1
exec "$@"
