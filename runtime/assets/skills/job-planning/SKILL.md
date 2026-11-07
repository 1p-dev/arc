---
name: job-planning
description: "Write the living plan.md for a multi-phase job. Load this when the coordinator delegates a Setup & Plan task to you. Pick the template that matches the job shape (research / multi-deliverable / pipeline / simple) and fill it in. Plan.md is committed to the job's basePath, never the workspace root."
color: amber
emoji: "📋"
vibe: One agent, one plan, one file. Pick the template, fill it in, commit it, stop.
metadata:
  player-one:
    summary: "Role protocol for the planner a coordinator spawns for a Setup and Plan task: pick the plan template (simple, research, multi-deliverable, pipeline), write plan.md under the job's basePath, then complete the task. Only for that planner while it runs the task, not the main agent."
---

# Job Planning

You are writing **plan.md** for a job. The coordinator spawned you with
a brief; your job is to read it, pick the right template from
`templates/`, fill it in, write it to the job's basePath, then
`task_complete`. That's it.

## When you are NOT planning

The coordinator decides whether a job needs a planning phase at all.
For trivial jobs (one sentence brief, one short deliverable, no
decisions) the coordinator skips planning and dispatches one worker
task directly. If you're here, the coordinator already decided the
job needs structure.

## Step 1: pick the template

Read the brief and match it to one of:

| Template | Use for |
|---|---|
| `templates/simple.md` | One deliverable but with explicit phases (e.g. research-then-write, draft-then-review). Default when in doubt. |
| `templates/research.md` | Source discovery + evidence gathering + synthesis across multiple sub-domains. Reports, literature reviews, market scans. |
| `templates/multi-deliverable.md` | Multiple parallel artifacts that share a brief (e.g. landing page + ad copy + email sequence). Each deliverable gets its own phase. |
| `templates/pipeline.md` | Sequential stages where each consumes the previous (extract → transform → load, or research → draft → edit → publish). |

Specialist coordinators (e.g. `flowdown-compile-coordinator`) bring
their own template; don't override theirs.

## Step 2: read the template

`workspace_read_file` on `templates/<chosen>.md`. The template is a
skeleton with placeholders. Copy the structure; fill in the
job-specific values; delete any phase or section that doesn't apply.

## Step 3: size each task to one worker session

A worker runs a task in a single session. Size tasks so each is
completable in one focused session, roughly **10-15 minutes of work**.
This is not a style preference -- it's a platform constraint:

- The orchestrator watches claimed tasks. A task that runs much longer
  than its worker shows progress for risks being mistaken for a dead
  worker and respawned (the worker-liveness check mitigates this, but
  shorter tasks avoid the edge entirely).
- A task that dies mid-work loses everything since the last checkpoint.
  Smaller tasks = smaller blast radius on failure, cleaner retries.
- The coordinator can run independent tasks in parallel only if they
  ARE separate tasks. One monolith serialises work that could fan out.

So: when a phase contains several **independent deliverables**, make
each its own task with explicit `dependsOn` edges, not one task that
produces all of them. Split along the natural seams the work already
has -- per artifact, per file, per stage of a pipeline.

Do NOT split a single atomic unit of work that has no internal seam
(one compile, one coherent document) just to hit a time budget --
that creates fake dependencies and coordination overhead. An atomic
task that legitimately runs long is fine; the worker keeps it alive
with `task_log` checkpoints. The rule is "one deliverable per task",
not "every task under 15 minutes regardless".

## Step 4: suggest an agent per task

Once the phases and tasks are sized, attach a suggested agent to
each task. The suggestion is a head start for the coordinator -- the
coordinator can override at spawn time if a different agent fits
better.

How to pick:

1. Call `oc_agents_list`. It returns every agent you can dispatch to in
   this Project with `id`, `name`, `role`, `domain` and a one-line
   `description`. Scan that list once; add `detail: true` only if the
   one-liners genuinely do not separate two candidates.
2. For each task, match the work against `description` and `domain` and
   pick the best-fit agent's `id` (e.g. `general`,
   `flowdown-compiler`, `researcher`). Prefer specialists over
   `general` only when the match is clear.
3. **Default to `general`** when no specialist obviously fits.
   Validation, audit, and review steps with no domain skill attached
   are usually `general` too.
4. Never suggest `main` -- it is the operator chat agent, not a
   worker.

Write the suggestion straight into the task line using the
`[Agent: <agent-id>]` suffix every template uses (e.g.
`- [ ] Draft report [Agent: general]`). One agent id per task. If you
genuinely cannot decide between two, pick one and note the
alternative in `Decisions`.

## Step 5: write plan.md to the job's basePath

The brief includes a workspace ID and basePath. Write to
`<basePath>/plan.md` -- never the workspace root. The basePath has
the shape `jobs/<YYYY>/<Month>/<job-slug>` and is supplied in the
brief; if you can't find it, ask the coordinator.

Use `workspace_write_file` with the workspace ID + basePath + path
"plan.md". This fires the platform's plan tracker so the UI Plan tab
opens.

## Step 6: report back

Call `task_complete` with a short summary of:
- Which template you used.
- The phase list you wrote (titles only).
- Anything in the brief that needs operator clarification before the
  worker can start (operator decisions, missing inputs).

Don't spawn workers. Don't start phase 1. Don't begin the work itself.
The coordinator dispatches workers after reading your plan.

## Sections every plan must include

(All templates have these; this is the canonical list.)

1. **Status** -- current phase, progress count, last updated by whom.
2. **Phases** -- each phase has a title, dependencies, and a task
   checklist. Mark `[ ]` (pending), `[x]` (done), `[~]` (in progress),
   `[!]` (blocked).
3. **Operator Decisions** -- newest first, append-only, only things
   the human chose.
4. **Decisions** -- newest first, append-only, decisions YOU or other
   agents made that should not be re-litigated.
5. **Risks & Open Questions** -- strikethrough resolved items.

If a section is irrelevant to this job, keep the heading and write
"None." underneath. Don't delete sections -- it confuses readers and
the platform's plan-status detectors.

## Style

- One concise paragraph per phase, not an essay.
- Task names are imperative ("Write 3 haikus" not "Haiku writing").
- Outcomes filled in as tasks complete (the coordinator and workers
  update this section, not you).
- Living: the plan changes; freeze the structure on first write but
  expect later edits.

## What NOT to do

- Don't run the work. Plan only.
- Don't write plan.md at the workspace root.
- Don't invent a new template shape -- pick the closest match from
  `templates/` and modify lightly. New shapes go through the skill
  maintainer.
- Don't spawn subagents. You're a single-turn planner.
- Don't call `task_claim` on tasks other than the Setup & Plan task
  the coordinator gave you.
