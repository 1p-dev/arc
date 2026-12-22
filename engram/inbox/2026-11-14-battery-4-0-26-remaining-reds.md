---
date: 2026-11-14
kind: finding
tags: [battery, v4.0.26, dev-fake, keyless-local, flaky, tc-tests]
topic: The v4.0.26 battery's last reds were a connect timeout, two test types and a vitest cycle, and a keyless local endpoint alone still serves a turn
---

# v4.0.26 battery, the remaining reds (2026-11-14)

- **No user-facing bug.** An instance whose only provider is a keyless local endpoint serves a turn on the 4.0.26 tag and on main, with the model pinned and with none pinned (`runtime/src/gateway/keyless-local-only-turn.e2e.test.ts`, 2 of 2 on both, on a runner). 791ee6553b, the phase 7 retirements and phase 1's placement do not touch it: a keyless endpoint has no stored account, so it has no place and is routable.
- **dev-fake-turn.e2e "gateway connect timeout"**: the helper's first hello had its default 10 s, and a full boot on a loaded shard answers slower. The suite passes alone at the tag and at main. It now passes `connectTimeoutMs` (60 s, scaled).
- **tc-tests**: two test-only type errors, `boot-config-not-rewritten` (the legacy fixture set `apiKey` and an `Authorization` header on rows typed by the current schema; 42fb072efe's cast did not give an index signature to the named rows) and `fold-sources-tool` (the create mock lacked `backend`). Both fixed; `npm run typecheck` in platform-tests is clean.
- **runtime-agents 1/3**: `Cannot access 'DEFAULT_RECOVERY_DELAY_MS' before initialization`, an unhandled rejection from the registry's dynamic import of the orphan-recovery module (a cycle under vitest's module runner). The call is now inside the same `catch` as the import failure. All 427 files had passed.
- **tests-unit 3/4**: 190 of 190 passed, then a vitest worker RPC timeout ("onTaskUpdate") on a loaded runner. Clean at main (SHARD 3/4, 190 of 190, no error).
- **runtime-agents 2/3**: only `model-fallback.test.ts`, already fixed.
- `oxfmt` from the repo root with `runtime/node_modules/.bin/oxfmt` finds no config and flags files that are fine; run it from `runtime/`.
