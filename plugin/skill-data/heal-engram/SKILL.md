---
name: heal-engram
parent: heal
description: Diagnose Engram sleep failures, stalled health checks, queues, cooldowns and global circuit state, then trace the affected Memory Space, Fold binding, Workspace or READ.md and WRITE.md contract and apply only authorised repairs.
metadata:
  openclaw:
    emoji: "🧠"
    always: false
disable-model-invocation: true
---

# Heal Engram

Start with `engram_status`. It is read-only and reports the coordinator pause reason, circuit history, queue counts, scan timing and each Memory Space's sleep state. Its Memory Space list is paged; while `memorySpaces.hasMore` is true, increase `memoryOffset` by the number of returned items so a later fault is not missed.

## Read the status correctly

- `cooldown` is a global safety pause after a failed run. It resumes through the coordinator after the reported deadline.
- `circuit_disabled` means repeated failures have stopped Engram globally. `disabled` means the coordinator setting is off.
- `resource_pressure` and `low_capacity` are capacity gates. Preserve the work and let the platform retry when capacity returns.
- `runtime_unavailable` points to the Engram runtime adapter rather than a Memory Space filing fault.
- A Memory Space's `faultAt` and `faultReason` are diagnostic history. They do not by themselves mean that Memory Space was disabled.

Only the operator may clear a cooldown or re-enable the global circuit, through the Engram page. No agent tool may perform either action.

## Trace the affected layer

Use the affected slug from `engram_status`, then inspect the narrowest relevant surface:

- `memory_system_list`, `memory_system_get` and `memory_system_settings_get` for registration, enabled state, thresholds, paths and pending inbox work.
- `context_search` for a Fold retrieval check. Use `fold_sources` and the `fold-api` skill when the binding or index is the suspected layer.
- Workspace inspection tools for the registered root and its `README.md`, `READ.md`, `WRITE.md` and `system/access.json`. `READ.md` must describe when the Space applies, `WRITE.md` must name only usable intake paths and note guidance, and access must grant what the run needs.
- Queue status, `lastScanAt` and `nextScanAt` from `engram_status` to distinguish a scheduled wait from a stalled run.

Preserve the exact error, affected slug, paths and timestamps before changing state.

## Repair within current authority

Use the existing guarded tools only after the fault is identified:

- `memory_system_rescan` repairs missing registry discovery.
- `memory_system_attach_fold` repairs a missing or stale Fold attachment. Use `fold_relocate` for an already-bound system whose root genuinely moved, following `memory-system` and `fold-api`.
- Workspace edit or write tools repair incorrect or missing contract files. Keep them faithful to the existing files and layout.
- `memory_system_settings_set` repairs an incorrect per-space sleep setting or threshold when the operator intended that change.

If policy withholds a repair tool, report the exact discrepancy to main or the operator. Do not bypass the gateway with raw database or unscoped filesystem edits.

## Verify

Call `engram_status` again, re-read any repaired contract or binding, and run one narrow `context_search` when Fold was involved. An active cooldown may remain after the underlying fault is repaired; the operator decides whether to clear it or wait for automatic recovery.
