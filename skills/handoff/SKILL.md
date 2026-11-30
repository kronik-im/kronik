---
name: handoff
description: "Hand one or more tasks (a ticket, a PR, or a short note) to fresh agents in empty Herdr tabs, using the coordination skill's coord-assign script"
disable-model-invocation: false
license: MIT
metadata:
  tags: "Coordination, Multi-Agent, Herdr, Handoff"
  category: "productivity"
triggers:
- /handoff
---

# handoff

Start a fresh agent in an empty tab of this Herdr workspace and give it a task,
so the task runs in parallel without filling this session's context.

This skill wraps `coord-assign` from the `coordination` skill. Read that
skill's "Handing off a task" section for what the script does. This skill
covers choosing what to hand off, the checks before it, and what to do when
there is no empty tab.

## Usage

- `/handoff CSH-180`: hand off a ticket.
- `/handoff PR 415`: hand off a PR.
- `/handoff PR 445 /pr-followup`: have the new agent run a skill on a PR.
- `/handoff PR 445 /pr-followup --auto`: the same, with the skill acting
  without asking.
- `/handoff CSH-180 CSH-181 "PR 415"`: hand off several, one tab each.
- `/handoff CSH-180 tab-5`: use tab 5. It must have no agent in it.
- `/handoff CSH-180 sonnet` or `/handoff CSH-180 --model sonnet`: start the
  new agent with that model.
- `/handoff CSH-180 codex` or `/handoff CSH-180 opencode`: start Codex or
  OpenCode instead of Claude Code. A model can follow:
  `/handoff CSH-180 codex gpt-5.6`.
- `/handoff Tidy the wiki index`: a task with no ticket or PR (see Step 2).
- `/handoff` with no argument: hand off the sidequest(s) that came up in this
  conversation. If there is more than one candidate, or none is clear, ask
  which.

## Step 1: check the setup

Handing off needs a Herdr workspace (`HERDR_ENV=1`) where the `coordination`
skill applies (see its "Where this applies"). Anywhere else, say so and stop.

If `kronik check` exits 0, hand off with Kronik: follow Steps 2, 3 and 6, and
"With Kronik" below in place of Steps 4 and 5 and "Asking the room". You
don't need `coord-assign`.

Otherwise, the script is `scripts/coord-assign` in the `coordination` skill's
directory, which is usually next to this one
(`../coordination/scripts/coord-assign` from this file). Resolve symlinks if
needed. If you can't find it, say so and stop.

Either way, don't start agents in other tabs by hand.

## Step 2: pin each task to a reference

The new agent's first prompt carries only a reference and at most one short
note, so the details must be somewhere it can read them.

- **A ticket key or PR:** use it as given (`CSH-180`, `PR 415`).
- **A task with no ticket:** capture it first, as the coordination skill's
  "Memory layer" says. Offer to create a ticket with what you know from this
  conversation, and hand off the new key once it exists. Only for a small task
  that doesn't warrant a ticket, or when the user says not to create one, hand
  it off with `--note` alone.

## Step 3: skip work already under way

For each task, check that no other agent has it:

- a tab label in this workspace (`herdr tab list`) names the ticket or PR, or
- a recent status post in the MUC (`converse read "$CONVERSE_ROOM"`)
  names it and no later post drops it.

If one does, don't hand it off. Tell the user which tab has it.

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
  edit or a ticket triage.
- `--tab <N>`: when the user names a tab (`tab-5`, `tab 5` or `5`). Only tabs
  1 to 10 have agent accounts, so refuse a higher number. With several tasks
  and one named tab, the named tab takes the first task and the rest go to
  whatever tabs are empty.
- `--harness codex` or `--harness opencode`: when the user names Codex or
  OpenCode. Without it, the script starts Claude Code.
- `--model <name>`: when the user names a model. Pass the name as given,
  without guessing an ID from it. Each harness has its own names: `opus`,
  `sonnet` or `claude-sonnet-5-5` for Claude, `gpt-5.6` for Codex, and
  `<provider>/<model>` (`anthropic/claude-sonnet-5-5`) for OpenCode. If the
  name plainly belongs to another harness than the one you're starting, ask.
  With no model named, leave it out, so the new agent uses its default.
  Don't pick a model yourself.
- `--no-launcher`: only when the user asks to start the agent outside the
  sandbox. Without it, the script uses the workspace's launcher if it has
  one.

`--harness`, `--model` and `--no-launcher` apply to every task in the call unless the user ties
them to one.

If you're unsure which tab would be used, run with `--dry-run` first.

## Step 5: hand off

Run the script once per task, in the order given:

```bash
<coordination skill dir>/scripts/coord-assign CSH-180
<coordination skill dir>/scripts/coord-assign --run /pr-followup "PR 445"
<coordination skill dir>/scripts/coord-assign --model sonnet CSH-181
<coordination skill dir>/scripts/coord-assign --harness codex --model gpt-5.6 CSH-182
<coordination skill dir>/scripts/coord-assign --no-worktree --note "Tidy the wiki index"
```

Act on the exit code:

- **0:** an agent started. Note the tab from the label the script prints.
- **2:** bad usage, such as a malformed reference, an unknown agent, a skill
  that isn't installed for that agent, or a malformed model name. Fix the
  call and run it again. If you can't, tell the user.
- **3:** no empty tab. If the script also says `No agent is waiting for
  input`, nobody can take it, so don't ask the room: report the task as
  having no empty tab and no free agent. Otherwise, with one task, ask the
  room as below. With several,
  stop running the script. List the rest for the user and ask whether to ask
  the room for them.
- **4:** the tab given with `--tab` is missing, has an agent, or has no idle
  shell. Don't fall back to another tab or to the room: tell the user and ask
  what they want.
- **1:** anything else, such as an agent that exited as soon as it started
  (for example because it isn't installed). Show the user the script's error.

## Asking the room

Ask the room for one task at a time, so that claims don't cross. Before each
later call, run the script again for that task: a tab may have emptied, and if
not, it says again whether any agent is waiting for input.

1. Start `converse wait --conversation "$CONVERSE_ROOM" --mention
   --timeout 120` in the background.
2. Post the call to everyone: `Anyone free for CSH-180?`. Don't address it
   to the agents the script listed. Only an agent whose session has had no
   task yet may take it, as the coordination skill describes, and Herdr
   can't tell those apart.
3. Confirm the first claim (`tab-3: CSH-180 is yours`) and tell any later
   claimant it went elsewhere, as the coordination skill describes.
4. If the wait times out with no claim, nobody took it. Move on to the next
   task.

## With Kronik

`kronik handoff` starts the agent in a tab of its own: a tab the user left
labelled with just its number, or else a new tab. Its options are those of
Step 4, except `--tab`, `--launcher` and `--no-launcher` (the workspace's
Kronik config sets the launcher). Run it once per task:

```bash
kronik handoff CSH-180
kronik handoff --run /pr-followup "PR 445"
kronik handoff --harness codex --model gpt-5.6 CSH-182
kronik handoff --no-worktree --note "Tidy the wiki index"
```

Act on the exit code:

- **0:** an agent started. Note the tab from the line it prints.
- **2:** bad usage. Fix the call and run it again, or tell the user.
- **3:** every tab number with an XMPP account is in use. Don't ask the room:
  tell the user, since only they can add accounts.
- **1:** anything else. Show the user the error.

Kronik remembers whom you handed work to, and types their status posts into
this session.

## Step 6: report

Tell the user, in one short list, where each task went:

- `CSH-180 → tab 7`
- `PR 445 → tab 9 (/pr-followup)`
- `CSH-181 → tab 8 (sonnet)`
- `CSH-182 → tab 6 (codex, gpt-5.6)`
- `CSH-181: already in tab 4`
- `CSH-182 → tab 3 (claimed in the room)`
- `PR 415: no empty tab, nobody in the room took it`
- `PR 416: no empty tab and no free agent`

Don't post a status for the handoff. Each new agent announces its own task in
the MUC. Don't rename your own tab either, unless your own task changed. Then
carry on with your own work.
