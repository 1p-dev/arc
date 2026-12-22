---
created: 2026-02-22
updated: 2026-02-25
---
# Team Orchestration Data Model

Data model for the team orchestration plugin. Follows RFC openclaw/openclaw#10036 to allow easy migration if the RFC merges into OpenClaw core.

## Types (runtime/src/orchestration/types.ts)

### Team

```ts
Team {
  id: string
  name: string
  coordinator: { agentId: string; role: string; mode: "normal" | "delegate" }
  members: string[]
  config: object
}
```

### Task

```ts
Task {
  id: string
  teamId: string
  title: string
  description: string
  status: "pending" | "planning" | "approved" | "claimed" | "done" | "failed"
  assignedTo?: string
  dependsOn: string[]
  plan?: string
  planApprovedBy?: string
  sessionKey?: string        // linked agent session
  artifacts?: TaskArtifact[] // attached outputs
}
```

### TaskActivity

```ts
TaskActivity {
  id: string
  teamId: string
  taskId: string
  agentId?: string
  action: string            // e.g. "claimed", "completed", "log", "attach"
  detail?: string
  ts: string                // ISO 8601
}
```

### TaskArtifact

```ts
TaskArtifact {
  kind: string              // "diff", "test-result", "file", etc.
  label: string
  content: string           // inline text/reference
}
```

### MailboxMessage

```ts
MailboxMessage {
  id: string
  teamId: string
  fromAgentId: string
  toAgentId?: string   // undefined = broadcast; "operator" = human alert
  subject?: string     // used by escalation messages ("Escalated: {title}")
  body: string
  sentAt: string       // ISO 8601
  readBy: string[]     // includes "operator" when marked read via operatorMarkRead
}
```

## Tools injected into agent sessions

**Team tools:** `team_create`, `team_list`, `team_status`, `team_run`

**Task tools:** `task_add`, `task_claim`, `task_complete`, `task_fail`, `task_submit_plan`, `task_approve_plan`, `task_reject_plan`

**Work visibility tools:** `task_log`, `task_attach`, `task_link_session`

**Task retry:** `task_retry` (resets task + sends escalation to coordinator)

**Mailbox tools:** `teammate_message`, `teammate_broadcast`, `teammate_inbox`

## Storage

**Current (2026-02-25+):** SQLite database at `~/.openclaw/jobs/orchestration.db`. 6 tables: jobs, tasks, runs, activities, messages, meta. Complex objects stored as JSON text columns. No foreign key constraints. Uses `node:sqlite` (Node 22+ `DatabaseSync`). See [SQLite migration decision](sqlite-migration.md).

**Legacy (pre 2026-02-25):** JSON files at `~/.openclaw/jobs/` -- one JSON per job (config, tasks, mailbox), plus `{jobId}.activities.json` (append-only) and `{jobId}.runs.json`. Legacy import runs automatically on first startup.

Artifacts: inline on Task objects (text/references, not separate files).

## TaskActivityKind

`"created" | "claimed" | "completed" | "failed" | "retried" | "escalated" | "plan_submitted" | "plan_approved" | "plan_rejected" | "log" | "attach" | "session_linked"`

The `"escalated"` kind was added for retry-with-escalation (replaces `"retried"` when escalation context is sent).

## Reserved agent IDs

- `"operator"` -- sentinel value for `toAgentId` in mailbox messages. Not a real agent. Bypasses team membership validation. Used by the operator inbox feature for human-attention alerts.

## Coordinator modes

- `normal` -- coordinator directs work, agents execute
- `delegate` -- coordinator delegates sub-coordination to member agents

## Upcoming: job-centric refactor

This data model will be replaced by the job-centric model. Key changes: Team becomes `JobTeam` (nested on Job), `teamId` becomes `jobId` on all types, new `Run` and `WorkspaceRef` types added. See [job-centric refactor decision](job-centric-refactor.md).

## History

- 2026-02-22: Designed alongside plugin architecture; follows RFC openclaw/openclaw#10036
- 2026-02-23: Added TaskActivity, TaskArtifact types; Task extended with sessionKey and artifacts; work visibility tools added
- 2026-02-23: MailboxMessage extended with subject, sentAt; "escalated" activity kind; "operator" reserved agent ID; task_retry tool added
- 2026-02-24: Job-centric refactor planned -- this model will evolve into Job/Run/Task
- 2026-02-25: SQLite migration -- JSON file storage replaced with SQLite database; 6 tables; all function signatures preserved
