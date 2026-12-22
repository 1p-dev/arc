---
created: 2026-04-12
updated: 2026-09-30
---

# Work router

Unified decision skill for choosing how an agent should execute work. Replaced the older `job-triage` skill.

## Spectrum

`work-router` covers:

- ANSWER: reply directly.
- INLINE: do the work in the current session.
- ORCHESTRATE: the current chat leads helpers while the operator participates.
- JOB: create or continue durable, unattended coordinated work.
- FLOW: run or author a Flowdown flow.

It also defines upgrade paths: inline -> job, inline -> flow, job -> flow, and flow + job composition.

When asked to orchestrate with the operator present, main leads the helpers through `orchestrating-parallel-agents`. Creating a job just to delegate orchestration adds an unwanted coordinator hop. A later move to unattended JOB work is explicit and discussed with the operator.

## Mandatory Step 0

Before classifying the work, gather context:

- Existing flows that already handle the task.
- Relevant skills.
- Warm/recent sessions that could be continued.
- Whether the current agent is the right agent.
- Operator preferences.

The default tool is `context_search`, which fans out across available sources. If a relevant recent session is found, suggest continuing there as a productivity tip, not as a forced redirect.

## Consultation rule

Ask the operator before jobs, flows, production changes, or irreversible work. Ask when uncertain. Decide silently for answers and clear inline work.

## Skill integration

`agent-core` carries only an activation-trigger paragraph telling agents when to read `work-router`; detailed routing lives in the skill. Execution skills (`work-router`, `job-coordinator`, `job-worker`, `flowdown`, `flowdown-executor`) all gained `## Objective` sections so agents understand the purpose and boundary of each mode.

## Bounded recurring work

Fit recurring work to its collection cap and timeout rather than raising the timeout to accommodate an unbounded loop. Produce the primary deliverable before optional experiments, and make optional failures nonfatal. Push set difference and deduplication into queries or SQL; use disjoint segments and one ordered, first-match decision pass rather than repeated ID reconciliation in model reasoning. A judge orchestrator gathers and tabulates independent judgements without reclassifying them itself; the proposed stricter threshold in the source was not an adopted default. Completion notifications describe the agent's own completed work, not an automatic message's existence. an internal note.

## History

- 2026-04-12: `work-router` built, `job-triage` deleted, references updated.

## Current activation boundary

The full `work-router` is no longer a default hint or the entry point for every request that produces or changes something. The force-loaded nano classifier decides first whether the execution shape needs durable orchestration. Focused one-off coding routes directly to `coding-router`; a simple timed reminder routes to `schedule-router`.

Load `work-router` when the request is explicitly job-, flow-, process- or task-shaped, or when repeatability, recurrence, persistent state, ordering, approvals, background execution, auditability or multi-agent coordination materially affects the solution. A recurring substantive work product is a work-router case even if the user's wording sounds like a routine; an ambient condition check or reminder is not.

Examples: `Add a null check` is inline coding. `Research competitor pricing and write a report` requires the job decision. `Make onboarding repeatable and auditable` requires the flow decision. `Remind me every day at 08:30 to check email` stays with scheduling. `Scan email daily and produce a prioritised briefing` loads the work router before choosing flow or job. The implementation and live correction are in an internal note.

September reconciliation: an internal note.
