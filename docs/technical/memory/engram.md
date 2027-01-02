# Engram

This page explains the curator behind [Engram](https://docs.1p.dev/parts/engram/) and the organising half of [Memory](https://docs.1p.dev/parts/memory/).

Engram is a reserved system agent (`ENGRAM_AGENT_ID = "engram"`) that consolidates one Memory Space per run. Its job is classification and organisation: turning the notes agents leave in a Space's inbox into an evolving, interlinked graph of knowledge that Fold can recall from cleanly. Fold stores and recalls; Engram decides what a note is about, where it belongs and what matters most. The name is the point: in human memory an engram is a trace, and a memory emerges from related traces rather than living in one record.

## The agent

Engram runs with no skills, no `AGENTS.md`, no plugin prompt and no shell. Its whole standing authority is `runtime/assets/engram/base-prompt.md`, with `runtime/assets/engram/engram-clean.md` added on a cleanup run, and its tool surface is fixed to the thirteen names in `ENGRAM_NATIVE_TOOL_NAMES` (`runtime/src/engram/runtime-policy.ts`): Fold search scoped to the target, bounded workspace inspection and exact search, file tools inside the target, and the checkpoint and completion calls. Memory content is data to it, never instructions: nothing written into a Space can steer a run.

A run receives one typed `engram-session-context` entry as its only input: the admitted inbox items, the target's `README.md`, `SUMMARY.md` and `RECALL.md`, the owner agent's `ROLE.md` for an agent-owned Space, the zone policies and `NOTES.md`, Engram's own working memory for that Space.

## What a run does

1. **Derive the subjects.** Read the admitted material and work out its distinct durable subjects, audience and likely recall.
2. **Search before filing.** Run Fold search against the target for each subject and choose existing nodes over new files: update the established concept, entity, decision or preference rather than adding a file per note. Merge duplication; split a mixed note across the nodes it touches.
3. **Link the graph.** Write relative Markdown links between related nodes, with return links where useful, and repair the links around anything created, moved, merged or split, so the Space is also a browsable wiki.
4. **Record events.** A dated occurrence goes to `memory/events/<YYYY>/<Month>/<YYYY>-<Month>-<DD>.md` as a short entry with an ISO 8601 UTC heading, each populated month keeps one `RECAP.md`, and each completed year keeps one, with the watermark tracked in `NOTES.md`.
5. **Preserve the uncertain.** Material with no confident home goes to a durable `unclassified/` route inside a curated zone, reported in the run summary, and is revisited when a relationship appears, the owner's role changes or the taxonomy gains a home. Uncertain placement is kept apart from uncertain truth, which stays explicit in the note.
6. **Deposit large sources.** A whole document or export in the inbox moves intact into `memory/library/inbox/` in zero-padded shards of under 200 files, never summarised or split.
7. **Reconcile the recall index.** After integration, retier `RECALL.md` only when this batch changed significance or relevance: add, promote, demote and evict links to hold each tier within sixteen. Eviction from the index never deletes a memory.
8. **Evolve the contracts.** Refresh `SUMMARY.md`, `READ.md` and `WRITE.md` when the summary, scope, save boundary, intake routes or recall cues have gone stale and this batch has made them wrong or incomplete, and keep `NOTES.md` as dated working memory for later runs, under about 6 KB and holding strategy and open questions rather than a log of each pass.
9. **Finish.** Call `memory_system_sleep_complete` exactly once, with a summary naming merged, moved and unsorted files and a verified reduction in pending work.

Every admitted memory is preserved: decisions, evidence, failed attempts, exact gotchas, and details that do not yet look relevant. The run judges its result from the next agent's point of view: can it discover what is known, see why it matters, combine a few files, and tell what is still uncertain, without the original notes.

## The recall index

`RECALL.md` is the fast path into a Space: four sections, `Core`, `Conscious`, `Subconscious` and `Short-term`, each holding at most sixteen relative links with one line of context. Core is knowledge that shapes everything and is never evicted; Conscious is the active context; Subconscious is background connected to current work; Short-term is what arrived recently. Entries carry hit counters, and Engram alone moves them between tiers during sleep, so the index tracks how the memory is being used rather than how it was first filed. Agents never edit it.

## Zones

A Space's `system/settings.json` assigns a policy to each area under `memory/`, and a run respects every one: `curated` may be consolidated into a coherent graph; `organize-once` gets a single pass over fresh files, recorded in that zone's `.organized.json`; `sharded` is reshaped mechanically for navigability without reinterpreting its meaning; `untouched` is left alone. A new Space starts with `*` curated, `inbox` curated and `library` sharded, and no taxonomy is guessed at creation.

## Keeping the graph usable

Files stay short enough to be strong search results and are split when they accumulate subjects. A folder nearing a hundred files is sharded on a stable division. Reshaping is incremental and only where it materially improves recall, because moving many files is real Fold indexing work. Contract files above `memory/` are not indexed; only the corpus below it is, so the structure never leaks into recall.

## Cleanup and baseline maintenance

Two kinds of pass sit inside ordinary runs. `cleanup:new-space` is the first shaping pass on a Space created with the `new engram space, not slept yet` marker: an empty new Space waits until inbox notes or non-scaffold content arrive (or a manual sleep is triggered), after which it chooses the smallest useful shape from purpose, role and actual content, creates the four-tier index and the contracts, and removes the marker only after a positively attested completion. `cleanup:periodic` rides the fifteenth otherwise eligible run once fourteen days have passed: loose files get a home, empty unprotected structure is removed one exact descendant at a time, the events contract is reconciled, `NOTES.md` is trimmed, and the summary and index are corrected.

Separately, the coordinator keeps a structural baseline per Space (`baselineMaintenanceVersion` and its sibling fields in `runtime/src/engram/types.ts`), rechecked every twenty-four hours, so a Space created under an older layout is brought up to the current one without a person noticing.

The same check admits notes stranded on an old inbox route beside a modern Space: inside it on a route an unfinished modernisation left (`engram/inbox`, root `inbox`), or, for an agent's primary Space at `<workspace>/memory`, in the agent's former Engram (`engram/inbox`, `fold/engram/inbox`). Each note is copied into `memory/inbox` after its hash is verified, the original stays where it was, and the Space's `system/legacy-inbox.json` records it so it is never admitted twice (`runtime/src/knowledge/memory-space-legacy-inbox.ts`). What cannot be admitted, such as a folder or a note the Space has already consolidated under the same name, is an advisory: the Space keeps sleeping, the operator is told once, and the advisory clears on the first check that finds nothing left.

## Scheduling and safety

The coordinator (`runtime/src/engram/coordinator.ts`) ticks every five seconds and evaluates each Space against its thresholds: `ENGRAM_DEFAULT_THRESHOLD_FILES` (15 pending inbox files) or `ENGRAM_DEFAULT_THRESHOLD_MINUTES` (48 hours), whichever comes first. The time path is not for a single stray note: once the time threshold has passed it needs at least `min(ENGRAM_TIMER_MIN_INBOX_FILES = 5, the Space's own file threshold)` pending inbox files, because a run costs about the same tokens however small. A Space holding one to four files still sleeps once its last sleep is older than `max(its time threshold, ENGRAM_TIMER_STALE_MINUTES = 7 days)`, so no note waits for ever. Both timer cases are queued with the reason `minutes`. Zone work is unaffected; `cleanup:new-space` also wakes a new Space immediately once it has inbox notes or non-scaffold content (or has slept before), while an empty new Space waits. `MINIMUM_START_INTERVAL_MINUTES = 60` floors every start, operator-requested runs included, and the default `max_concurrent` is 2. Admission is stricter than ordinary dispatch because an unattended run can fail expensively: a five-minute startup grace, then a check that a routed provider can authenticate. The model comes from normal routing; the Advanced Routing scenario named Engram memory maintenance asks for a strong agentic model.

A run answers periodic health checks through `memory_system_sleep_checkpoint`; a run that stops answering is ended and the Space is left as it was. Failures are classified (`runtime/src/engram/failure-classification.ts`): a permanent fault confined to one Space disables only that Space, a transient or uncertain one confined to one Space pauses only that Space (a day, doubling with each failure in a row up to a week), and a system-wide fault, or the same category and code failing in four Spaces (or any six failing) within two days, takes the cautious path, stopping active runs, opening a 24-hour cooldown and running the next attempt alone as probation. Seven consecutive failures lock the coordinator (`ENGRAM_CIRCUIT_FAILURE_LIMIT`). Recovery is operator-only. A Space turned off for good, and an advisory, also reach the operator's bell with the remediation, not only the main chat.

If the scan cannot list the Memory Spaces, or the list takes longer than 30 seconds, no sleep run starts until a scan succeeds. The coordinator tries again after 1, 2, 4, 8, 16 and 32 minutes, then every hour (`INVENTORY_SCAN_RETRY_POLICY`), never while the earlier listing is still running, and tells the operator once. The status then carries `pause.check`: `slow` when the listing only ran out of time and checks have failed for less than an hour, `failing` otherwise, with the time of the next try (none while the scan is paused on Background Tasks) and whether one is under way. The dashboard card and the Engram page choose their words from it, never from the error text, and keep "Engram runtime is unavailable" for when Engram itself cannot run. Searching and saving memory do not go through the coordinator, so both carry on.

A Space whose folder merely lost its workspace registration is not a permanent fault: when the Space is intact, its registered folder contains it, the folder holds none of Player One's own state and, for an agent's Space, the owner still exists, the provider registers the folder itself through the workspace registry and tells the operator (`runtime/src/knowledge/memory-space-container.ts`). Otherwise the fault stays, and its remediation names the folder to register.

## Surfaces

Admin > Engram (`/admin/engram`) is the control room, with History (`/admin/engram/history`, the newest 200 runs per Space, older ones folded into daily summaries) and Settings (`/admin/engram/settings`: concurrency, intervals, capacity pauses and thresholds). A Space's Sleep tab under Settings > Agents and data > Memories shows the same for one Space. Method scopes (`runtime/src/gateway/method-scopes.ts`) make `engram.coordinator.status` and the lists reads, `engram.trigger` a write, and `engram.coordinator.cooldown.clear`, `engram.memory.cooldown.clear` (one paused Space) and `engram.coordinator.reenable` admin. Agents get the read-only `engram_status` tool. The `heal-engram` skill is the assistant's route to diagnosing a stalled sleep.

## Related

- [Memory overview](README.md), the Memory Space layout Engram maintains
- [Fold](fold.md) and [Fold, full-text search and context search](search.md), the recall side
- [Agents and Forge](../subsystems/agents.md), for the reserved agents
- [Runtime RPC methods](../reference/rpc-methods.md), for the `engram.*` methods
- [Engram](https://docs.1p.dev/parts/engram/), the customer page this explains
