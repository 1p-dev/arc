---
name: heal-engram
parent: heal
description: Diagnose Engram sleep failures, stalled health checks, queues, cooldowns and global circuit state, then trace the affected Memory Space, Fold binding, Workspace or READ.md and WRITE.md contract and apply only authorised repairs.
metadata:
  player-one:
    emoji: "🧠"
    always: false
disable-model-invocation: true
---

# Heal Engram

Start with `engram_status`. It is read-only and reports the coordinator pause reason, circuit history, queue counts, scan timing and each Memory Space's sleep state. Its Memory Space list is paged; while `memorySpaces.hasMore` is true, increase `memoryOffset` by the number of returned items so a later fault is not missed.

## Read the status correctly

- `cooldown` is a global safety pause after a failed run. It resumes through the coordinator after the reported deadline.
- A Memory Space with its own `cooldownUntil` is paused alone: its run ended without the verified-completion call, or with a transient or unknown fault confined to it (`faultCode` says which). Only that space waits for the deadline while the others keep sleeping. `consecutiveParks` above 1 means it failed again after its last pause, so it waits longer each time, up to a week. When four Memory Spaces share a `parkSignature` (the fault's category and code), or six are paused whatever their signatures, within two days, Engram treats the fault as shared and takes the global `cooldown`. The operator's cooldown clear lifts both kinds and starts that count again; **Resume now** beside one paused Memory Space lifts that one alone.
- `circuit_disabled` means repeated failures have stopped Engram globally. `disabled` means the coordinator setting is off.
- `resource_pressure` and `low_capacity` are capacity gates. Preserve the work and let the platform retry when capacity returns.
- `runtime_unavailable` points to the Engram runtime adapter rather than a Memory Space filing fault.
- A Memory Space's `faultAt` and `faultReason` are diagnostic history. They do not by themselves mean that Memory Space was disabled.
- A note refused for safety is set aside unindexed under `held-back/` and listed in `heldBackNotes` while sleep continues for the rest of the Space; the operator either rewrites it without the unsafe details and moves it back to the inbox, or moves it out of the index.
- Once the cause of a permanent fault is fixed, triggering sleep (`memory_system_sleep_trigger` or **Re-enable & run** on the Dashboard card) turns sleep back on and queues the run in one step.

Only the operator may clear a cooldown, resume a paused Memory Space or re-enable the global circuit, on the Engram page's **Settings** tab. Overview reports the cooldown but cannot lift it, so send the operator to Settings by name: pointing at the page alone leaves them hunting on the tab that shows the state. No agent tool may perform either action.

## Trace the affected layer

Use the affected slug from `engram_status`, then inspect the narrowest relevant surface:

- `memory_system_list`, `memory_system_get` and `memory_system_settings_get` for registration, enabled state, thresholds, paths and pending inbox work.
- `context_search` with `raw: true` for a Fold retrieval check: raw mode shows what retrieval found, before a ranker could drop it. Use `fold_sources` and the `fold-api` skill when the binding or index is the suspected layer.
- Workspace inspection tools for the registered root and its `README.md`, `READ.md`, `WRITE.md` and `system/access.json`. `READ.md` must describe when the Space applies, `WRITE.md` must name only usable intake paths and note guidance, and access must grant what the run needs.
- Queue status, `lastScanAt` and `nextScanAt` from `engram_status` to distinguish a scheduled wait from a stalled run.

Preserve the exact error, affected slug, paths and timestamps before changing state.

## Repair within current authority

Use the existing guarded tools only after the fault is identified:

- `memory_system_rescan` repairs missing registry discovery.
- `memory_system_attach_fold` repairs a missing or stale Fold attachment. Use `fold_relocate` for an already-bound system whose root genuinely moved, following `memory-system` and `fold-api`.
- Workspace edit or write tools repair incorrect or missing contract files. Keep them faithful to the existing files and layout.
- `memory_system_settings_set` repairs an incorrect per-space sleep setting or threshold when the operator intended that change.

If policy withholds a repair tool, report the exact discrepancy to main or the operator. Do not bypass the runtime with raw database or unscoped filesystem edits.

## A Space outside every registered workspace

`memory_workspace_not_registered` means no registered workspace contains the Space. The platform registers the Space's folder itself when the Space is intact and its folder is safe to register, and tells the operator, so a Space that still carries this fault is one it would not repair: its folder is missing or does not contain it, the folder also holds Arc's own state, or the Space's owner agent was deleted. The fault's reason says which, and its remediation names the folder. Registering a folder as a workspace and re-enabling Sleep are the operator's; for a deleted agent's Space, whether to keep it at all is theirs too.

## Notes left in an old inbox folder

`memory_space_legacy_inbox_unadmitted` is an advisory, not a fault: the Space keeps sleeping. A modern Space consolidates only `memory/inbox`, and its baseline check copies notes it finds on an old route into it (the Space's own `engram/inbox` or root `inbox`, or `engram/inbox` and `fold/engram/inbox` beside an agent's primary Space), keeping the originals and recording each in the Space's `system/legacy-inbox.json`. The advisory lists what it did not copy and why: a folder, a link, a file over 64 MiB, or a note the Space already consolidated under the same name, which is most likely a copy made by hand. For each, the content either is already in the Space, and the original can go, or it is not, and moving the file into the Space's `memory/inbox` admits it. The advisory clears on the next check that finds nothing left.

## An ambiguous legacy layout

`memory_space_baseline_layout_ambiguous` means a legacy Space holds real content on two inbox routes at once, so nothing can tell which one is its actual memory. Sleep stays off for that Space until one route is the only one holding anything. The routes are `engram/inbox` with `engram/library`, root `inbox` with `library`, and the modern `memory/inbox` with `memory/library`.

An empty directory beside the real inbox is not ambiguity and never raises this fault, so you do not need to delete any directory to clear it. **Emptying the losing route is enough.** That matters because you have no directory-delete tool: moving the files out is the whole repair.

Merge with the ordinary Workspace file tools, and treat the content as irreplaceable:

1. **Decide which route stays.** The one holding the Space's real history wins: usually the larger, older tree, and the one whose paths match what `context_search` already returns. When the two look equally real, stop and ask the operator rather than guessing.
2. **Inventory both routes.** `workspace_list_files` over each inbox and each library. Record every relative path and size before touching anything, and note any name that exists on both sides.
3. **Move file by file, never in a batch.** `workspace_move_file` within the Space, inbox into the winning inbox and library into the winning library. Keep the relative shape underneath.
4. **Never overwrite on a collision.** Where the same name exists on both sides, move the incoming file under a suffixed name such as `<name>.merged.md` and say so in the report. Losing one of two same-named memories is the one outcome worse than the fault.
5. **Verify, then leave the empty directories alone.** Re-list both routes. The losing inbox and library must be empty and every file must be accounted for at its destination. The bare directories are harmless.
6. **Let the fault clear itself.** The next baseline check picks the single route that holds content. Ask the operator to re-enable Sleep for that Space, then confirm with `engram_status`.

Do not edit contracts, rewrite settings or reorganise the winning tree as part of this. That is Engram's own cleanup work during a later sleep.

If a Space's Memory sits in a workspace you cannot reach, you cannot repair it from here: each agent's own workspace is reachable only by that agent. The operator can. Give them the slug and the merge decision you would have made, and tell them to open that Space on the Memories page, then Files, and move the losing route's files into the winning one. The collision rule above is theirs to follow too.

## Verify

Call `engram_status` again, re-read any repaired contract or binding, and run one narrow `context_search` with `raw: true` when Fold was involved. An active cooldown may remain after the underlying fault is repaired; the operator decides whether to clear it or wait for automatic recovery.
