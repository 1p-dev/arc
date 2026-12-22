---
created: 2026-02-24
updated: 2026-02-24
---
# Central Orchestration Service

Background service for the team plugin that detects and recovers stuck tasks. Replaces the `createTeamService()` stub.

## Architecture -- "Service = brain, UI = muscle"

The plugin API cannot spawn agent sessions (`OpenClawPluginApi` has no `agentCommand` or `callGateway`). The orchestrator detects problems server-side and sets a `needsResume` flag on the team. The UI polls `team.healthCheck` every 15s, picks up alerts, and fires `gw.request("agent", ...)` to resume the coordinator. Fire-and-forget.

## Implementation

**Files:** `runtime/src/jobs/orchestrator/`. `orchestrator.ts` is a 29-line entry point re-exporting six modules by responsibility -- `timings.ts` (the 30 s cadence and the stuck-task thresholds), `attention.ts`, `task-recovery.ts`, `resume.ts`, `health-check.ts` and `service.ts`. `createOrchestrationService()` lives in `service.ts` and is registered via `registerService` from the plugin's boot sequence, which reaches it through `player-one/plugin-sdk/player-one-jobs-orchestration`.

**That registration must NOT be process-globally guarded.** The plugin loader's registries are isolated per callsite, and the first evaluation may belong to a short-lived one the gateway never starts. A guard would let a throwaway registry claim the slot while the real loop never runs -- no sweep, no stuck-task recovery, no resume, and nothing in the log to say so. This is the inverse of the register-once rule that applies to most boot-time work. The poll timer is a closure inside `createOrchestrationService` for the same reason: there is no module state to share, so nothing here belongs on a `resolveGlobalSingleton` slot.

### Startup recovery

On gateway start, scans all teams. Any task in `claimed` or `planning` status is from a dead session -- reset to `pending`/`approved`, set `needsResume: true`.

### 30s poll cycle

Four checks, run every 30 seconds:

1. **Stuck claimed tasks** -- claimed >10min, no activity in 5min. Reset to pending + needsResume.
2. **Stuck planning tasks** -- no activity in 10min. Reset to pending + needsResume.
3. **Unhandled failures** -- failed tasks with no escalation activity. Escalate + message coordinator + alert operator.
4. **Idle coordinator** -- pending tasks exist, none claimed, no activity in 2min. Set needsResume.

### Cooldown

90s between resume attempts. Max 3 attempts before alerting operator instead.

## Team type extension

```typescript
orchestrator?: {
  needsResume?: boolean;
  needsResumeReason?: string;
  needsResumeSince?: string;
  lastResumedAt?: string;    // cooldown: 90s
  resumeAttempts?: number;   // cap at 3
};
```

## Gateway methods

### `team.run`

Accepts `{ teamId, task, strategy? }`. Generates coordinator prompt via `buildTeamSystemPrompt()`, creates dedicated session key (`agent:<agentId>:team-<teamId>-<uuid>`), stores on `team.coordinator.sessionKey`, returns `{ coordinatorAgentId, prompt, sessionKey }`. The UI fires the agent call.

### `team.healthCheck`

No parameters. Iterates all teams, returns alerts for any with `needsResume: true`. For each alert: builds resume prompt, generates dedicated session key, clears the flag, increments `resumeAttempts`. Returns `{ alerts: [...] }`.

## UI integration

`useTeamHealthCheck()` hook in `teamsApi.ts`, mounted in `Layout.tsx` at app root. Polls every 15s. For each alert, fires `gw.request("agent", ...)` with the resume prompt and session key. Checks `useGatewayStatus()` before polling.

`runTeam` updated to two-step pattern (like `retryTask`): calls `team.run` for prompt + session key, then fires `gw.request("agent", ...)`.

## History

- 2026-02-24: Implemented and deployed; verified stuck task recovery and health check resumes in production
