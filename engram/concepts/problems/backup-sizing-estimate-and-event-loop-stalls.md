---
created: 2026-10-19
updated: 2026-10-19
---

# The backup size estimate: accuracy and event-loop stalls

The Backup tab sizes a full backup before it starts (`backup.export.estimate`, and the same sizing inside `backup.export.start`). Two things went wrong in turn: the estimate was smaller than the backup it described, and on a busy instance sizing blocked the gateway's event loop for seconds at a time. Rules that came out of both are below; the file map and tests are in [dev-skills/backup/architecture.md](../../../dev-skills/backup/architecture.md) and [testing-and-pitfalls.md](../../../dev-skills/backup/testing-and-pitfalls.md). Part of an internal note.

## Symptoms

- The page said 8.94 GB in 17 parts and the backup wrote 15.09 GB in 35; a later one said 9.59 GB and 22 parts against 12.26 GB and 32. A "wont_fit" or rolling-window plan made from such a number is wrong.
- Opening the Backup tab on a large instance logged `[event-loop] blocked for 1.6 to 2.24 s` back to back (about every 2.4 s, CPU about 101% of wall) for roughly 24 s per visit, while Past backups sat on "Loading..." for 45 s and more.
- Sizing took 57 to 66 s cold on a 16 GB instance with about 170,000 files and 1.2 GB of transcripts, past the tab's 30 s request timeout.

## Why the estimate erred small

It assumed compression (a fixed 0.6 ratio, then text at half), though media, models and archives do not shrink; it counted parts as archive bytes over the part size while `ZipPartWriter` cuts on bytes appended before compression; and, the larger cause, it walked the census tree once while packers carry some trees twice (an agent's workspace through the agent packer and its Workspace row, a Memory Space inside its Workspace, a chat's uploads again with the chat) and never saw a Workspace outside the config home.

## The rule: size by packing, never below the backup

`estimate.ts` resolves the export's own entity list (`resolveExportEntities`, shared with `export.ts`) and runs the export's own packers into `SizingPartWriter` (`sizing-writer.ts`), a `ZipPartWriter` subclass whose byte sink only counts, so the part-cutting rules stay in one place (the sink is a seam: `openPartSink`, `writeEntry`, `finishPartSink`, `discardPartSink`). An entry counts at zlib's `deflateBound` of its uncompressed size plus 132 bytes of zip records and its name twice; each part adds 1024 bytes of end records and is counted as `age`-encrypted. Sizing stats files rather than reading them (JSON up to 4 MiB is still read and redacted, since redaction can change its size), measures database snapshots as file plus `-wal`, measures row dumps on the live database through the same row encoder, counts transcripts by size with uploads found by a byte search for the `<chat-attachments>` marker, and never opens the vault (unticked it adds a 128 KiB allowance for the left-out list; with secrets it needs `operator.admin`). Tests compare against real writes and fail when the estimate is below the real bytes or parts. Known residue: a one- or two-character credential masks as `***`, so a redacted transcript can grow by two bytes per match.

Network mounts other than the ones holding the instance's roots are not walked while sizing (`sizing-mounts.ts`, from `/proc/self/mountinfo`); the estimate names them (`notMeasured`) and plans the rolling window. Full backups still pack an agent's workspace twice and a Memory Space's folder again; deduplicating needs the agent and Workspace packers and their restore appliers changed together, and was left as an operator decision.

## The rule: sizing is a shared, bounded, cancellable run

- One sizing per backup (`measureBackup`): joined while running, cached for 60 s for the tab's display only; `startBackup` sizes afresh or joins a run in flight. The key is the request reduced to what sizing reads (`normaliseSizingRequest`, an unknown key refused). One sizing runs at a time on the instance (`takeSizingSlot`); at most 3 wait (`MAX_QUEUED_SIZINGS`), a fourth gets `SizingBusyError` (a start never is); a start's run outranks estimate-only runs; one person keeps one run over all their pages; a run holding the slot past `SIZING_TIME_LIMIT_MS` (10 min) is aborted and its failure kept until `backup.export.estimate` is called with `retry: true` (the tab's Measure again).
- `backup.export.estimate` answers at once with `state: "ready"` or `state: "measuring"` and progress (`entitiesDone`, `entitiesTotal`, `files`, `bytes`); the tab polls every 2 s. A run goes on while a connection that asked stays open, so `backup.export.estimate.release` (operator.write) lets go one connection's watch when the tab unmounts or Include secrets changes: the app keeps one WebSocket for every page, so "while the connection is open" never ended when a tab closed. Another page of the same person on the same backup keeps the run. Deleting an export while its start is sizing stops that sizing (`cancelBackupStart`).
- The reply bound must be able to fire. A start that waited 8 s for sizing replied in 27.8 s because `resolveSelection` ran thousands of synchronous steps back to back; every loop now yields. (That bound was later removed altogether when start began replying at once.)

## The rule: nothing in a backup run holds the event loop

The stall was not the suspected synchronous `walkFiles` (used by no backup path). It was the flow packer: `flowPacker.list` and `flowPacker.deps` each called `listFlows({ includeUnregisteredTriggers: true })`, which for every registered Workspace did synchronous `existsSync`, `readdirSync` over the flows folder including each flow's vendored `node_modules`, `statSync`, `readFileSync`, `parseFlow` and a SQLite read of the latest build, with no turn given; `resolveSelection` visited every flow (twice per flow, and `resolveExportEntities` resolves twice) and gave the loop a turn only every 25 visits. On a 306-Workspace instance (11 with a flows folder, 95 `FLOW.md`, 706 folders per listing, about 125 ms a listing) that is about 2 s per turn.

- `yieldTurnIfDue(signal?)` (`runtime/src/shared/event-loop-turns.ts`) gives the loop a `setImmediate` turn once 20 ms (`TURN_BUDGET_MS`) have passed since any loop last gave one, and throws the signal's reason once it aborts. Time decides, not a count, because what an item costs depends on the instance. It is used in `resolveSelection`, `countSelection`, `measureEntities`, `walkFolder`, `walkRoot`, the row-dump measure, the chat list (`listChatsInProjects`, async, per page of 500) and `listFlows`. The run's `AbortSignal` reaches the resolve phase too, so a run let go stops within a turn.
- `withFlowListing` (`pack-flows.ts`, AsyncLocalStorage) lists the flows once per estimate run and per export run, never kept from one run to the next. `flowPacker.list` for explicit ids lists nothing.
- Measured on a local fixture of that shape, with a 5 ms timer sampling the loop: before, 26.2 s, 107 waits over 50 ms, longest 1,903 ms, 21.2 s blocked; after, 4.5 s, 0 waits, longest 33 ms; identical entry and byte counts.
- Past backups was never coupled to the estimate in the UI; it waited on the blocked gateway. A UI test lists past backups while the estimate never answers, and a runtime test times `backup.export.list` every 50 ms during a sizing.

Profiling traps: `Profiler.start` itself blocks the loop for about 200 ms, so the first "stall" is the instrument, and an async function's continuation is sampled under the microtask rather than its caller, so inclusive time per caller under-reports. A steady-state estimate writes nothing to `1p.db`; the only write it can cause is the first call in a process of `ensureContextSourceStoreReady`, which runs the one-time legacy Fold-source import and may insert its `fold_sources_legacy_import_v1` marker.

## Adding a `backup.*` method

Four pins name the method list and each went red in turn: `method-scopes.ts` (and its test), `gateway/player-one-registrations/registration-order.json`, the handler count in `backup-state.plugin-graph.test.ts` (27 after the release method) and the advertised list in `platform-tests/unit/backup-gateway-rpc.test.ts`. Find them all by running every test file that calls `registerBackupGatewayMethods` (11 runtime files plus the platform RPC surface), not the files the change touched. `docs/technical/reference/rpc-methods.md` is generated, so do not hand-add the method.

## Evidence

an internal note, an internal note, [the stall lane](../../events/2026/10/2026-10-02-backup-estimate-stalled-the-gateway.md). Earlier loop-stall history: [gateway readiness and event-loop safety](../workflows/gateway-readiness-and-event-loop-safety.md).
