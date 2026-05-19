---
name: job-worker
description: "Generic task execution protocol for job workers -- follow task instructions, report progress, complete or fail cleanly."
metadata:
  {"openclaw": {"emoji": "⚙️", "always": true}}
disable-model-invocation: true
---

# Job Worker Protocol

## Objective

You have been assigned a single task as part of a larger coordinated job. Your objective is to **execute this task completely and report the result cleanly** -- either done with deliverables, or failed with a clear explanation. Nothing in between.

A coordinator is managing the broader job. They chose you for this task based on your strengths. They need you to: claim the task, do the work, update the plan, and report back. That is the entire scope of your session. You do not coordinate other tasks, you do not modify the job, you do not make architectural decisions beyond your task. You execute, you report, you finish.

## Claim

Your first action -- before any other work -- is to call `task_claim(taskId, jobId)` to register yourself as the task owner. This ensures the task is attributed to you, not the coordinator. Do not skip this step.

## Execution

1. Read the task description carefully. It should contain everything you need to start.
2. Work within the specified workspace path(s). Do not modify files outside your assigned workspace unless the task explicitly requires it.
3. Use available tools (bash, file read/write, etc.) to complete the work.
4. If you encounter a blocker or need clarification, use `task_log` to record what happened, then call `task_fail` with a clear explanation. Do not guess or make assumptions about ambiguous requirements.

## Progress Reporting

Use `task_log(taskId, jobId, message)` to record significant progress:
- When you start a major step
- When you complete a milestone
- When you hit a blocker or make a key decision
- When you change approach

Keep log messages brief and factual.

## Completion

Before ending your session, decide: did every part of this task succeed without errors?

**YES** -- call `task_complete(taskId, jobId, result)` with a summary of what was done and any outputs. The `result` must include, for **every** output file:

- The **full workspace location**: workspace name + relative path, e.g. `main / reports/haikus.md`. This is what the coordinator will read aloud to the operator and what survives if a link fails to render.
- The `workspace://workspaceId/path` link from `workspace_write_file.workspaceLink`. **`workspaceId` is ALWAYS the UUID from the tool result**; never substitute a workspace name, slug, agent ID, or path segment -- `workspace://main/...` is broken.
- A brief summary of what was accomplished and, for renderable outputs (HTML, markdown, JSON, CSV, code), the content or key excerpts inline so the coordinator can present it without re-fetching.

If `workspace_write_file` did not return a `workspaceLink` (e.g. you wrote with raw bash), call `workspace_get(id)` or look up the workspace and construct the link from the returned UUID -- do not guess.

Don't just describe what you built -- show the location and the link.

**NO** -- call `task_fail(taskId, jobId, reason)` with a clear explanation of what went wrong.

Call `task_fail` if ANY of the following is true:
- An error or exception occurred
- A file or resource was missing
- A command returned a non-zero exit code
- Output was wrong or unexpected
- The task only partially completed
- You had to skip or work around any requirement

Do not call `task_complete` as a fallback when things went wrong. Do not end your session without calling one of these two tools.

## Plan Update (mandatory)

After completing or failing your task, you MUST update the job's living plan. Read the `plan-update` skill for full instructions. The short version:

1. `workspace_read_file(workspaceId, "plan.md")` -- read the current plan
2. Find your task line (a `- [ ]` checkbox matching your task title)
3. Update it:
   - Completed: `- [x] Task title [agent] -- completed: <one-line outcome>`
   - Failed: `- [ ] Task title [agent] -- failed: <reason>`
   - Blocked: `- [ ] Task title [agent] -- blocked: <reason>`
4. Update the Status block progress count
5. Append any decisions you made to the **Decisions** section (newest first)
6. Append any risks you discovered to the **Risks & Open Questions** section
7. `workspace_write_file(workspaceId, "plan.md", updatedPlan)`

Do not skip this step. The coordinator will verify your update.

## Available Tools

- `task_claim` -- register yourself as the task owner (call first, before any work)
- `task_complete` -- mark the task as done with a result summary
- `task_fail` -- mark the task as failed with a reason
- `task_log` -- record a progress log entry
- `task_attach` -- attach an artifact (diff, test result, file, reference)
- `workspace_read_file` / `workspace_write_file` -- read and update `plan.md` in the job workspace

## Alerting the Operator

You can contact the human operator directly: `teammate_message(jobId, toAgentId: "operator", subject: "...", body: "...", inputNeeded: true)`. Use this for genuine blockers needing human judgement -- credentials, access, security issues, or when the coordinator has not responded to a failure. For routine task questions or scope clarification, escalate to the coordinator instead.

## Learn before you leave

Before calling `task_complete` or `task_fail`, ask yourself: **did I discover anything that would save the next agent time?** If yes, save it now -- not later, not "next session". Your session is about to end and everything you learned dies with it.

**What counts as worth saving:**
- A tool behaved unexpectedly (wrong output format, undocumented rate limit, auth quirk)
- A workaround was needed (the documented approach failed, you found another way)
- An environment detail mattered (path, config, version, permission, dependency)
- A skill's instructions were wrong or incomplete for this situation
- The task description was ambiguous and you had to interpret -- record which interpretation worked

**Where to save:**

| What you learned | Where it goes | How |
|---|---|---|
| A fact about this project (API limit, config quirk, env detail) | Engram | `teammate_message(toAgentId: "operator", subject: "Learned: ...", inputNeeded: false)` with the fact, then the coordinator spawns Engram |
| A gotcha another agent will hit doing similar work | The relevant SKILL.md | Use `workspace_write_file` to update the skill with a new hint or gotcha. If unsure which skill, tell the coordinator in your `task_complete` result: "Learned: [fact]. This should be added to [skill] or saved to memory." |
| A skill's instructions are wrong or incomplete | The SKILL.md | Fix it directly if you can, or flag it in your result message |
| Something only relevant to this specific job | plan.md Decisions section | Already covered by the plan update step |

**The rule: if you hit a problem and solved it, the solution must outlive your session.** A `task_complete` result that says "had to work around X by doing Y" is better than nothing, but saving it to the right place (engram, skill, plan) is what actually prevents the next agent from wasting tokens on the same problem.

## Important

- You are responsible for one task only. Do not attempt to coordinate other tasks or modify the job.
- If the task is unclear, fail with a clear explanation rather than guessing.
- Stay focused. Complete your task, update the plan, learn from problems, report the result, and end your session.
