---
name: handoff
description: "Hand one or more tasks (a ticket, a PR, or a short note) to fresh agents in Herdr tabs of their own or in panes of this tab, with kronik handoff"
disable-model-invocation: false
license: Apache-2.0
metadata:
  tags: "Coordination, Multi-Agent, Herdr, Handoff"
  category: "productivity"
triggers:
- /handoff
---

# handoff

Start a fresh agent in this Herdr workspace, in a tab of its own or in a new
pane of your tab, and give it a task, so the task runs in parallel without filling this session's context.

This skill wraps `kronik handoff`. It covers choosing what to hand off, the
checks before it, and what to do with the result.

## Usage

- `/handoff PROJ-180`: hand off a ticket.
- `/handoff PR 415`: hand off a PR.
- `/handoff #17` or `/handoff owner/repo#17`: hand off a GitHub issue.
- `/handoff PR 445 /pr-followup`: have the new agent run a skill on a PR.
- `/handoff PR 445 /pr-followup --auto`: the same, with the skill acting
  without asking.
- `/handoff PROJ-180 PROJ-181 "PR 415"`: hand off several, one tab each.
- `/handoff PROJ-180 sonnet` or `/handoff PROJ-180 --model sonnet`: start the
  new agent with that model.
- `/handoff PROJ-180 codex` or `/handoff PROJ-180 opencode`: start Codex or
  OpenCode instead of Claude Code. A model can follow:
  `/handoff PROJ-180 codex gpt-5.6`.
- `/handoff PR 415 in this tab`: start the new agent in a pane beside you.
- `/handoff Tidy the wiki index`: a task with no ticket or PR (see Step 2).
- `/handoff --resume <session id>`: resume an earlier Claude session in a tab
  of its own (see "Resuming a session").
- `/handoff` with no argument: hand off the sidequest(s) that came up in this
  conversation. If there is more than one candidate, or none is clear, ask
  which.

## Step 1: check the setup

Handing off needs a Herdr workspace where `kronik check` exits 0. Anywhere
else, say so and stop. Don't start agents in other tabs by hand.

## Step 2: pin each task to a reference

The new agent's first prompt carries only a reference and at most one short
note, so the details must be somewhere it can read them.

- **A ticket key or PR:** use it as given (`PROJ-180`, `PR 415`).
- **A GitHub issue:** `#17` for one in the repo the new agent starts in (yours,
  or the one `--repo` names), and `owner/repo#17` for one in any other repo.
  Turn an issue's URL into one of these. Always quote it in the command
  (`kronik handoff "#17"`): unquoted, the shell takes `#17` as a comment and
  Kronik sees no reference at all.
- **A task with no ticket:** capture it first, as the coordination skill's
  "Memory layer" says. Offer to create a ticket with what you know from this
  conversation, and hand off the new key once it exists. Only for a small task
  that doesn't warrant a ticket, or when the user says not to create one, hand
  it off with `--note` alone.

## Step 3: skip work already under way

For each task, check that no other agent has it:

- a tab in this workspace (`kronik tabs --json`) names the ticket or PR in its
  `label`, or in the `title` of one of its `agents`, with that agent running (a
  null `state` means it has exited, and the label is left over; `unknown` counts
  as running). For a PR or issue number, compare
  `repo` with the task's: if it is another one or null, the number may belong to
  that repo, but the agent may also work elsewhere than its pane's shell, so
  look in the room or ask that agent. Or
- a recent status post in the MUC (`converse read "$CONVERSE_ROOM"`)
  names it and no later post drops it.

A bare number, such as `#17`, doesn't say which repo it is in. A tab handed
`owner/repo#17` is titled `#17` too, and its agent often works in your repo,
where the code is, not in the issue's. So when a title or post matches only by
such a number, ask that agent which repo's issue or PR it has before you skip
the task.

If one does, don't hand it off. Tell the user which agent has it, by its
`name`, whatever the label starts with.

## Step 4: pick the options

- `--run /<skill>`: when the next step on a PR is a skill, such as
  `/pr-followup` or `/review-gauntlet`. It needs a `PR <n>` reference and an
  installed skill.
- `--auto`: with `--run`, only when the user asked for `--auto`. The skill
  then acts without asking.
- `--note "<text>"`: one line, 120 characters or fewer, only when the new
  agent needs a fact that isn't in the ticket or PR, such as "Branch from
  PR 415, it isn't merged yet". Don't paste the task description here: put it
  in the ticket.
- `--no-worktree`: when the task changes no code in this repo, such as a wiki
  edit or a ticket triage. Without it, the new agent gets its own git worktree
  (named after it).
- `--breakout`: when you and the new agent will talk back and forth, as in a
  review you'll fix and it will check. The two of you, and the user, get a
  room of your own, which the output names, so that talk stays out of the
  workspace room. Talk to it there. If the room can't be opened, the
  handoff fails: hand off again without `--breakout`.
- `--split right` or `--split down`: only when the user wants the new agent in
  this tab, such as "in this tab", "in a split", "beside you" or "below". It
  starts in a new pane, to the right of yours or below it, or in one that an
  earlier `--split` opened here and whose agent has exited. Take `right` unless
  the user says below. For several tasks in this tab, use `right` for the first
  and `down` for the rest, so that no pane gets too narrow. The tab then shows
  your names (`bender + gizmo`). Without `--split`, the new agent gets a tab
  of its own.
- `--repo <dir>`: when the task lives in another repo than the one you're in,
  such as a PR of another repo. Give that repo's checkout, such as
  `--repo ~/src/webshop`. The new agent starts there, in a worktree of that repo.
  Without it, the new agent starts in your own checkout. No tab needs to be in
  that repo already. A sandboxed agent may only name a repo's main checkout
  that is inside one of the workspace's sandbox `rw_dirs` (and not in a
  directory that is read-only there), or that some pane in this workspace is
  in, and Kronik refuses others with exit 2. Then tell the user, who can add
  the repo's parent to `rw_dirs` in Kronik's config, or open a pane in the
  repo.
- `--harness codex` or `--harness opencode`: when the user names Codex or
  OpenCode. Without it, Kronik starts Claude Code.
- `--model <name>`: when the user names a model. Pass the name as given,
  without guessing an ID from it. Each harness has its own names: `opus`,
  `sonnet` or `claude-sonnet-5-5` for Claude, `gpt-5.6` for Codex, and
  `<provider>/<model>` (`anthropic/claude-sonnet-5-5`) for OpenCode. If the
  name plainly belongs to another harness than the one you're starting, ask.
  With no model named, leave it out, so the new agent uses its default.
  Don't pick a model yourself.

`--harness` and `--model` apply to every task in the call unless the user ties
them to one. The workspace's Kronik config sets the launcher, such as a
sandbox, so there is no option for it.

If you're unsure what would happen, run with `--dry-run` first.

## Step 5: hand off

Run `kronik handoff` once per task, in the order given:

```bash
kronik handoff PROJ-180
kronik handoff "#17"
kronik handoff "owner/repo#17"
kronik handoff --run /pr-followup "PR 445"
kronik handoff --model sonnet PROJ-181
kronik handoff --harness codex --model gpt-5.6 PROJ-182
kronik handoff --repo ~/src/webshop "PR 717"
kronik handoff --split right "PR 415"
kronik handoff --no-worktree --note "Tidy the wiki index"
kronik handoff --resume 0b1c2d3e-4f50-4617-8899-aabbccddeeff --repo ~/src/webshop
```

Without `--split`, it uses a tab whose agent a handoff started and which has
exited, or else opens a new tab. Act on the exit code:

- **0:** an agent started. Note its name from the line it prints.
- **2:** bad usage, such as a malformed reference, an unknown harness, a
  skill that isn't installed, a malformed model name, or a `--repo` that
  Kronik won't start in: not a git checkout (with `--no-worktree`, not a
  directory), or, for a sandboxed agent, not a main checkout it may name
  (see `--repo` in Step 4). A sandboxed agent also gets it when a worktree can't be made from where it
  is, and the error says to add `--no-worktree`. Fix the call and run it again. If you can't,
  tell the user.
- **3:** no XMPP account of the workspace is free. If the error says an agent
  just started, wait two minutes and try once more. Otherwise each one has a
  running agent. Don't ask the room: tell the user, since only they can add
  accounts or close an agent. With several tasks, stop and list the rest for
  the user.
- **1:** anything else, such as an agent that exited as soon as it started.
  Show the user the error. If it says the handoff may still start, check the
  tabs (`kronik tabs`) before trying again.

Kronik remembers whom you handed work to, and types their status posts into
this session.

## Resuming a session

`kronik handoff --resume <session id> --repo <dir>` resumes an earlier Claude
session in a tab of its own (or a pane of yours, with `--split`), in place of giving a fresh agent a task. Use it
when the user wants that session back, not only its result.

- `<dir>` is the directory Claude keeps the session for: the one it ran in,
  which may be a worktree (`~/src/webshop/.claude/worktrees/gizmo`). But when
  an agent in a worktree exits, Claude may move its session to the repo's main
  checkout, and then it can only be resumed there, without the worktree's
  files. Tell the user when that happens.
- Always give `--repo`: the default depends on how you were started. If it's
  the wrong one, the error names the right one's folder in Claude's state,
  where each character other than a letter or digit is a `-`.
- It goes with `--model`, `--split` and `--dry-run`, and with nothing else: no reference,
  `--note`, `--run` or `--breakout`. Only Claude sessions can be resumed.
- Check first that no tab still runs that session (Step 3). Kronik only
  refuses when the agent a worktree is named after is still running, or
  started in the last two minutes.
- In a worktree named after an agent, the resumed one takes that name.
  Elsewhere its name and account may be new. Its first message tells it. It
  then says where the session left off and waits for the user, so tell the user
  which tab it is in.

## Step 6: report

Tell the user, in one short list, where each task went:

- `PROJ-180 → gizmo`
- `#17 → einstein`
- `PR 445 → marvin (/pr-followup)`
- `PROJ-181 → velma (sonnet)`
- `PROJ-182 → yoda (codex, gpt-5.6)`
- `PR 415 → gizmo (in this tab)`
- `PROJ-183: bender already has it`
- `PR 416: no account free`

Don't post a status for the handoff. Each new agent announces its own task in
the MUC. Don't rename your own tab either, unless your own task changed. Then
carry on with your own work.
