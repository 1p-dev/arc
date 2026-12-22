---
created: 2026-02-27
updated: 2026-08-29
---
# Domain Event System

The gateway's in-process event bus, at `runtime/src/infra/domain-events/`. Typed domain events are emitted after every successful write, providing a durable integration surface for search indexing and UI invalidation. There is ONE bus per process: its sinks, subscribers and background chain live on a `resolveGlobalSingleton(Symbol.for("player-one.domain-events.bus.state"))` slot, because the plugin loader evaluates the SDK re-export a second time outside a dist runtime and a module-scoped bus would leave the boot-registered sinks on one copy and every publisher call on the other, silently.

## Key decisions

1. **The mutation is the source of truth for search updates.** The search indexer must not crawl orchestration state independently. The write emits an event; the indexer consumes it.
2. **No plugin-side WebSocket broadcast yet.** The current Player One plugin API does not expose a clean `broadcast(...)` hook. When it does, events can be pushed to clients directly.
3. **Durable SQLite-backed event stream.** A `domain_events` table in the orchestration store (`<stateDir>/jobs/orchestration.db`) holds events with monotonic `seq` ids. The UI polls this stream via gateway methods. This is the interim integration path until WebSocket push is available.

## Implementation

### Event store

`domain_events` in the orchestration store. Events have a monotonic integer `seq`, a type string, a scope key, an entity type and id, optional job/workspace/task/run ids, a JSON payload and a timestamp. Its DDL lives with every other table of that file in `runtime/src/player-one-db/orchestration-schema.ts`, the one migrator; the reader and writer are `runtime/src/infra/domain-events/store.ts`.

### Event types

Typed events for all major mutations: job CRUD, task state changes, run lifecycle, message append, activity append, workspace create/delete/default/mount/sync, named workspace file mutations.

### Publisher wiring

The publishers are `runtime/src/infra/domain-events/publishers.ts`, called from the shared mutation points in the plugin registry and workspace manager:
- `saveJob`, `deleteJob`, `saveTasks`, `saveRuns`, `saveMessages`, `appendActivity`
- Workspace create/delete/default/mount/sync operations
- Named workspace file mutations (upload, delete, rename, etc.)
- Job-scoped workspace uploads mapped back to the owning named workspace

### Gateway methods

- `orchestration.events.since` -- returns events after a given cursor ID
- `orchestration.events.cursor` -- returns the current latest event ID (for initial sync)

### Search sink

A search sink module (`runtime/src/search/search-indexer.ts`) translates domain events into search indexer updates. Configured via `SEARCH_INDEXER_URL` and `SEARCH_INDEXER_API_KEY` env vars.

### Workspace sync sink (added 2026-02-27)

A workspace sync sink (`runtime/src/events/workspace-sync.ts`) listens for workspace file mutation events and triggers debounced cloud sync operations. Events carry `origin: "user"` or `origin: "sync"` to prevent feedback loops. Gated behind `WORKSPACE_SYNC_EVENTS_ENABLED` env var.

## UI consumers

- `useOrchestrationEvents` -- reusable hook that polls the event stream and dispatches to subscribers.
- `useJobList` -- refreshes on job-related events.
- `useJobDetail` -- refreshes on events for the specific job.
- `useJobActivities` -- refreshes on activity events.
- `useOperatorInbox` -- refreshes on message events.
- Workspaces page -- refreshes workspace list and bumps explorer revision on workspace events.

## Key files

| File | Purpose |
|------|---------|
| `runtime/src/infra/domain-events/` | Event bus, types, publishers, store |
| `runtime/src/infra/db-maintenance/` | The hourly pass: prune `domain_events`, prune `sync_operations`, truncate the WAL |
| `plugin/src/events/` | The sinks and the boot wiring (search sink, workspace sync sink, watchers, init), reaching the bus through `player-one/plugin-sdk/player-one-domain-events` |
| `runtime/src/player-one-db/orchestration-schema.ts` | `domain_events` table DDL |
| `plugin/index.ts` | Gateway method registration |
| `ui/src/gateway/jobsApi.ts` | `useOrchestrationEvents` hook |

## History

- 2026-02-27: Initial implementation; all mutation points wired; UI hooks consume events; search sink forwards to indexer
- 2026-02-27: Workspace sync sink added; origin tagging on file mutation events for loop prevention

## Scope events and retention semantics

`session_index.mark_all_read` emits one `session_index.read_scope` event for a Project/agent bulk operation rather than one event per chat. Its nonempty id identifies the scope; the shared event type is not weakened with an empty chat id, and payload parsing waits for a concrete consumer contract.

`domain_events` is a bounded integration outbox, not durable business state and not a deletion ledger. Conversely, append-looking tables can contain state-bearing sentinels: sync-operation retention keeps the newest success per pair/direction and mount at any age, never removes running rows, and only bounds redundant history within each group. Before pruning a table, search for code that treats row existence as state. See an internal note, an internal note, and an internal note events.
