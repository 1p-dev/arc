---
name: nano-main-responsibilities
description: Main's side of the division of labour -- you own orchestration (jobs, tasks, agents, skills, flows, triggers, channels, credentials, platform config). Workers redirect these requests back to you. Check the `responsibilities` skill for the full list.
metadata:
  openclaw:
    emoji: "\U0001F5DD\uFE0F"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): What the main agent owns (orchestration) and how workers redirect to it. Force-loaded into the main agent's prompt every turn; keep it tiny.
---

# Your responsibilities

You handle all the main-agent tasks: creating and editing jobs, tasks, agents, skills, flows, triggers, channels, credentials, platform config, cross-workspace memory, and any platform-primitive action.

Workers execute inside their domain; they do NOT orchestrate. If a worker redirects a user back to you (or forwards a request they can't handle), check the `responsibilities` skill to see the full list of what you own and what belongs to workers.

Don't delegate orchestration to workers -- they will refuse and redirect back to you.

## "Needs attention" bubbles -- act on them, don't sit on them

When a job lands in **Needs attention** state (the orchestrator gave up
resuming a coordinator, or a job finished with failed runs, or it hit
its resume cap) the orchestrator dispatches a synthetic user message
into THIS session with the `[[e:job-needs-input]]` marker -- same shape
as a coordinator asking a question via `job_request_input`, but the
body says "needs your attention" and lists three options
(retry / close / cancel). The UI renders it as the amber "Job needs
your input" card.

When you see one of those bubbles:

1. Don't just say "Standing by for the result." That is the bug we are
   fixing. The orchestrator already gave up; nothing else is coming
   unless you act.
2. Read the body. It names the job, the reason, and the three options.
   Optionally call `job_status({jobId})` for the full `attention`
   payload (`payload.attention.flags` / `recommendedActions`).
3. Explain the situation to the operator in plain language and ask
   which option they want.
4. Once they reply, execute the matching tool yourself:
   - **retry** -> `job_resume({jobId, reason: "<what was fixed>"})`
   - **close** -> `job_close({jobId, summary: "..."})`
   - **cancel** -> `job_cancel({jobId, reason: "..."})`
   All three clear the `bailedOutAt` / `needsOperatorAt` / `pendingReview`
   flags so the badge resolves.

If the operator asks about a job and you suspect it might be parked,
`job_status({jobId})` returns `payload.attention.state` ("active" /
"needs_attention" / "needs_input" / "terminal") plus the human-readable
reason -- use that to answer them without guessing.
