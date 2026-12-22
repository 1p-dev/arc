---
created: 2026-02-23
updated: 2026-02-23
---
# Escalation via Mailbox

Task escalation reuses the existing mailbox messaging system rather than introducing a new tool or notification channel.

## How it works

When `task_retry` is called, before resetting the task state:

1. Captures `task.result` (failure details) and `task.assignedTo` (previous assignee)
2. Sends a `MailboxMessage` to `team.coordinator.agentId` with:
   - Subject: `"Escalated: {title}"`
   - Body: failure reason, previous result, previous assignee
3. Emits an `"escalated"` activity (not `"retried"`)
4. Resets the task to pending

The coordinator already monitors its mailbox. When it sees a message with subject starting with "Escalated:", it reviews the failure context and decides:
- Re-assign the same agent with adjusted instructions
- Assign a different agent
- Break the task into subtasks
- Report to the operator

## Why not a separate tool

- No new tool surface area to teach agents about
- Coordinators already check mailbox messages -- no new behaviour required
- Escalation context (failure reason, previous assignee) fits naturally in a message body
- The retry mechanism already exists; escalation just adds context to it

## Implementation

- `runtime/src/agents/tools/jobs/task-retry.ts` -- complete rewrite to capture context before reset
- `plugin/index.ts` -- gateway `team.retryTask` method updated with same logic
- `plugin/src/team-prompt.ts` -- "Escalations" section added to coordinator prompt
- `runtime/src/orchestration/types.ts` -- `"escalated"` added to `TaskActivityKind` union

## History

- 2026-02-23: Implemented as part of task retry enhancement
