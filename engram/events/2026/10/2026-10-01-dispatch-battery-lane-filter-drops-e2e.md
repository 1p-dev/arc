> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A dispatched battery with a lane filter never runs e2e, whatever with_e2e says (2026-10-01)

From 2026-09-30 to 2026-10-01 the orchestrator dispatched the release battery with an explicit `lanes=` list and `with_e2e=yes`, and reported "CI green including e2e" seven times. None of those runs had a `runtime-e2e` job: the lane filter selects exactly the lanes named, and `runtime-e2e` was not named, so `BATTERY_WITH_E2E=1` had nothing to add. The first runs that exercised e2e and the boot matrix were the v0.3.278 and v0.3.279 tag batteries, which found a stale Go live expectation in `backup-full-restore.e2e.test.ts` and three census-unowned paths in the fresh-tenant boot.

Rules that follow:
- When e2e matters, either dispatch with an empty `lanes=` (every lane, e2e included with `with_e2e=yes`) or name `runtime-e2e` in the list.
- Never read "no e2e failures" as "e2e passed": confirm the run's job list contains `runtime-e2e` (and `boot_matrix` when it matters) before reporting it.
- A release candidate gets one full battery with `boot_matrix=yes` and e2e before its tag, not only after.

## Current retrieval

- an internal note
