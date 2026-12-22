---
created: 2026-02-22
updated: 2026-02-22
---
# Resource Monitor Pattern

**Decision:** Use an abstract base class pattern for reactive resource monitors, not composition.

**Rationale:** Simplest approach. Matches the existing `GatewayClient` style. Each resource type is a single file with 3 methods.

## How it works

`ResourceMonitor<T>` abstract base class in `ui/src/monitors/resource-monitor.ts`:

1. `start(gateway)` -- subscribes to gateway status changes
2. On `connected`: calls `fetchData()` for initial state, subscribes to events from `eventNames()`
3. On event: calls `applyEvent(current, event, payload)` to merge into state
4. On disconnect/reconnect: tears down event subs, re-bootstraps cleanly
5. Emits typed `change` and `error` events

### Subclass contract (3 methods)

- `fetchData(gw: GatewayClient): Promise<T>` -- load initial state
- `eventNames(): string[]` -- which gateway events to subscribe to
- `applyEvent(current, event, payload): T | null` -- merge event into state (null = no change)

### Adding a new resource monitor

1. Create `ui/src/monitors/<resource>.ts` extending `ResourceMonitor<T>`
2. Implement `fetchData`, `eventNames`, `applyEvent`
3. Add singleton to `instances.ts`
4. Wire `start`/`stop` in `GatewayProvider`
5. Add convenience hook in `hooks.ts`

### Design choices

- **Separate `monitors/` from `gateway/`** -- monitors are higher-level services that consume the gateway
- **`instances.ts` for singletons** -- avoids circular dependency between hooks.ts and index.ts
- **Lifecycle driven by GatewayProvider** -- monitors don't auto-connect; explicitly wired for predictable behaviour
- **`teardownEvents()` on reconnect** -- prevents duplicate event handlers

### Implementations

1. **AgentsMonitor** (`agents.ts`) -- subscribes to `health` events, enriches with `agents.list` on connect.
2. **SkillsMonitor** (`skills.ts`) -- calls `skills.status`; `eventNames` returns `[]` (no real-time events). Refresh on demand. Mutation helpers `updateSkill()` and `installSkillDep()` live in hooks.

### React integration

- `useMonitor<T>(monitor)` -- generic hook, returns `{ data, loading, error }`
- Specific hooks: `useAgentsMonitor()`, `useAgentList()`, `useSkillsMonitor()`, `useSkillList()`, `useModelList()`
- Mutation helpers: `updateAgent()`, `updateSkill()`, `installSkillDep()` -- call RPC then refresh monitor
- `ModelChoice` interface: `{ id, name, provider, contextWindow?, reasoning? }`

## History
- 2026-02-22: Created with AgentsMonitor as first implementation (commit 30eb755)
- 2026-02-22: SkillsMonitor added as second implementation
- 2026-02-22: updateAgent mutation helper and useModelList on-demand fetch hook added
