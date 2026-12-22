---
created: 2026-05-18
updated: 2026-05-18
---
# Plugin Index Modularisation

`plugin/index.ts` can be split safely when each extraction preserves registration order, shared globals, and path semantics.

## Extraction Rules

- Keep `globalThis.__*` guard keys verbatim. They are runtime coordination points, not local implementation details.
- Modules that previously closed over shared state should read that state from `globalThis` or receive it as an explicit parameter.
- `register()` order still matters. Treat the slimmed root registration flow as documentation of startup order.
- Path math changes when code moves out of `plugin/src/`; check every `import.meta.url`, relative filesystem path, and dynamic import.
- When an RPC and hook shared an inline helper, move the helper into a shared module before moving either caller.
- Persistence helpers that used the old closure logger need `api.logger` or an equivalent logger passed in.
- Bottom-up extraction scripts must avoid overlapping ranges; the largest extraction may be the boot-time block, not a namespace.

## Verification

After each wave, build the plugin and run the same smoke recipe used for earlier extractions. Also compare static imports before and after to catch unused imports and missing namespace registrations.

## History

- 2026-05-18: Modularisation wave 1 established the extraction pattern and constraints.
- 2026-05-18: Wave 2 moved remaining RPC namespaces and surfaced shared-helper, logger, path, and two-block namespace constraints.
- 2026-05-18: Wave 3 lifted remaining hooks and boot init, collapsing the root static imports and leaving `register()` as the readable startup map.
