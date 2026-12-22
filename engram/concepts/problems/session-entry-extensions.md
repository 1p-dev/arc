---
created: 2026-05-19
updated: 2026-05-19
---
# SessionEntry Extensions

Adding custom fields to Player One `SessionEntry` has runtime traps beyond TypeScript shape changes.

## Gotchas

- SDK stub drift can fail loudly at runtime while typecheck still appears clean if the local stub does not mirror the gateway's real session shape.
- `loadSessionStore` uses an mtime cache with one-second resolution. Fast write-read cycles can appear stale unless the store invalidation path accounts for that granularity.
- Tool registration context is not the same as per-execute context. Session-specific loaded tools and skills must be read from the executing session, not from a captured registration-time context.

## Current Shape

Per-session loaded tools and skills now live on `SessionEntry`, not in a plugin sidecar. This lets Player One own the session state and keeps tool ordering relevant for prompt-prefix cache reuse.

## History

- 2026-05-19: Moved loaded tools and skills onto `SessionEntry` and recorded SDK stub, mtime cache, and context-capture gotchas.
