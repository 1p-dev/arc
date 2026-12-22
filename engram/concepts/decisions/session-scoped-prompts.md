---
created: 2026-02-25
updated: 2026-03-03
---

# Session-Scoped Prompts

Context injection in the job orchestration plugin now varies by session type. The `before_prompt_build` hook inspects the session key to determine what context to inject.

## Session types

| Session key pattern                       | Context injected                |
| ----------------------------------------- | ------------------------------- |
| `agent:<id>:subagent:job-<jobId>-<runId>` | Full coordination context       |
| Contains `task-<taskId>`                  | Task-specific context only      |
| Main/planner (default)                    | Lightweight active-jobs summary |

## Coordinator sessions

Receive the full coordination context:

- Job details (title, description, status)
- All tasks with status and assignments
- Mailbox messages
- Escalations and failures requiring attention
- Workspace details

## Task worker sessions

Receive only task-specific context:

- The single task being worked on
- Minimal job summary (title, description)
- Workspace path for the task

This prevents sub-agents from being overwhelmed with unrelated job state.

## Main chat sessions

**Removed entirely on 2026-03-01** (no `prependContext` or `systemPrompt`). The `job-triage` skill in the skills list was expected to handle orchestration decisions.

**Partially reinstated on 2026-03-02:** A lightweight first-turn `prependContext` was added back -- a single-line instruction telling the agent to read and follow the `job-triage` skill. This is necessary because Player One's skill injection is list-based (not inline), and the agent may skip skills if no description clearly matches. See [Player One skills mechanism](../apis/player-one-skills-mechanism.md).

No job state is injected into main chat sessions. The nudge only ensures the triage routing skill is consulted.

## Exclusions

Completed and archived jobs are excluded entirely from prompt injection. This directly addresses the context saturation problem diagnosed earlier (the "Both jobs are fully complete" bug).

## Session key format

Standardised to: `agent:<coordinatorId>:subagent:job-<jobId>-<runId>`

Used consistently across:

- `job.run` gateway method
- `job.retryTask` gateway method
- `job.healthCheck` gateway method

## Implementation

`runtime/src/jobs/model/prompt.ts` -- `buildJobContextForSession(sessionKey)` function parses the key and returns the appropriate context slice.

`plugin/index.ts` -- `before_prompt_build` hook calls `buildJobContextForSession` and appends result to the system prompt.

## First-turn vs subsequent-turn injection (refined 2026-02-25)

Within each session type, the hook further differentiates by turn:

- **First turn** (`event.messages.length === 0`): inject the full context as `prependContext`
- **Subsequent turns**: inject only a one-line status summary: `[Job "<title>" status: N pending, N in progress, N done, N failed | Job ID: <id>]`
- **Subagent sessions on first turn**: skip `prependContext` entirely because the spawn message already contains the full instructions

This prevents the full ~2000-word prompt from being repeated before every message. See [prompt repetition fix](prompt-repetition-fix.md).

## How gateway injection works

| Hook field          | Behaviour                                                                           |
| ------------------- | ----------------------------------------------------------------------------------- |
| `prependContext`    | Prepended to `params.prompt` (user message) every turn                              |
| `systemPrompt`      | Overwrites the session's system prompt slot via `setSystemPrompt`                   |
| `extraSystemPrompt` | Appended to system prompt under `## Job Context` heading (clean, invisible in chat) |

All job orchestration context injection uses `extraSystemPrompt` instead of
`prependContext`. This avoids polluting chat history and message bubbles; the
source-built runtime owns the system-prompt integration.

The only remaining `prependContext` usage is the main-chat triage skill nudge (a single-line instruction, not job state).

## Rationale

The previous approach injected full job state into every session. This caused:

1. Context saturation on long-running coordinators
2. Sub-agents receiving irrelevant coordination noise
3. Main agents being overwhelmed with completed job history

Scoping prompts by session type keeps each agent focused on its role.
