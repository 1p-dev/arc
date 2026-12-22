---
created: 2026-04-02
updated: 2026-04-02
---

# Coordinator session deletion bug

## Problem

After a gateway restart, the coordinator's chat session was destroyed by the main agent LLM. The system retried a failing resume operation 577 times over ~11 minutes, then the LLM decided to delete the session to resolve the conflict.

## Root cause chain

1. Gateway restart set `needsResume` on the job via the orchestration service
2. UI health check (`useJobHealthCheck`) told the main agent to `sessions_spawn` with a fixed label `"Coordinator resume: <job title>"`
3. The existing coordinator session already held that label -- `sessions.patch` failed with "label already in use"
4. This retried 577 times (one per second) across different WS connections
5. Main agent LLM eventually called `sessions_delete` to resolve the label conflict
6. Amplified by the orchestration service being registered 4x (one per plugin load callsite -- gateway startup, per-agent runner, compaction, config operations), creating duplicate poll timers

## Fixes

1. **Plugin `job.healthCheck`**: now returns `existingSessionKey` from active runs; UI can inject into the live session directly instead of spawning a new one
2. **UI `useJobHealthCheck`**: tries `sessions.resolve` first; only spawns a new session (with unique timestamped label) if the existing one is genuinely gone; adds explicit "do NOT delete sessions" instruction to the LLM
3. **Orchestration service singleton**: `globalThis` guard prevents duplicate timer registration across 4 plugin load paths
4. **Resume prompt**: includes previous session key so a new coordinator can `session_digest` the old conversation if the session was lost

## Key lesson

Sessions survive gateway restarts -- they are just text on disk. The correct resume path is to inject a message into the existing session, not spawn a new one. Session deletion should be treated as a last-resort destructive action, never offered to the LLM as a routine conflict resolution.

## Related

- [Player One plugin 4x loading](workspace-plugin-gotchas.md) -- the amplification factor
- an internal note --
  current transcript and compaction handling
