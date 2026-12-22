> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The Backup tab's estimate stalled the gateway: lane {bkstall} for {a80}

Date: 2026-10-02. Branch `lane/bkstall`, cut from `origin/main` at v0.3.283 (`818a86116`); the fix is `1d99faff9`.

## What was seen

On dev-host (v0.3.283), opening the Backup tab started the full-instance size estimate (`ui/src/pages/backups/BackupTab.tsx`, `backup.export.estimate`) and the gateway logged `[event-loop] blocked for` 1.6 to 2.24 s again and again, back to back (about every 2.4 s, cpu ~101% of wall, ~20% of it system time), for about 24 s per visit, while Past backups sat on "Loading..." for 45 s and more. The gateway journal on dev-host has the episodes at 17:46:49 to 17:47:13 and 17:48:11 to 17:49:11 that day, and an earlier one at 04:41.

## The cause, measured

Not the suspected one. The synchronous `walkFiles` in `runtime/src/backup/pack-files.ts` is used by no backup path (only re-exported); every file walk is `walkFolder` (`verified-walk.ts`), async and already yielding.

The measured cause is the flow packer. `flowPacker.list([id])` and `flowPacker.deps(id)` (through `findFlow`) each called `allFlows()`, which is `listFlows({ includeUnregisteredTriggers: true })` (`runtime/src/flowdown/list.ts`): for every registered Workspace an `existsSync` of its `flows` folder, a synchronous `readdirSync` walk of that folder including each flow's vendored `node_modules`, then `statSync`, `readFileSync`, `parseFlow` and a SQLite read of the latest build per flow, all with no turn given. `resolveSelection` (`deps.ts`) visits every flow, so it listed every flow twice per flow (and `resolveExportEntities` resolves twice), and gave the event loop a turn only every 25 visits (`VISITS_PER_TURN`): 50 listings back to back per turn. The packing then listed them again for each flow's `pack` and `deps`.

dev-host's shape: 306 Workspaces, 11 with a flows folder, 95 `FLOW.md` and 706 folders walked per listing. At ~125 ms a listing on dev-host that is the observed ~2 s per turn for the ~24 s the resolve phase lasts.

Measured on a local fixture of that shape (95 flows in three Workspaces among 300 without, 300 chats, 5,000 workspace files), a 5 ms timer sampling the event loop, no profiler:

| | estimate | waits over 50 ms | longest wait | time blocked | entries / bytes |
|---|---|---|---|---|---|
| before | 26.2 s | 107 | 1,903 ms | 21.2 s | 12,816 / 26,204,924 |
| after | 4.5 s | 0 | 33 ms (p99 15 ms) | 0 | 12,816 / 26,204,924 |

A larger fixture (2,000 chats, 40,000 workspace files, the same flows) after the fix: 0 waits over 50 ms, longest 39 ms with the CPU profiler running. The estimate's numbers are identical before and after.

The CPU profile of the stalls (inspector `Profiler`, 1 ms sampling) put the self time in `readdir` (7.3 s), SQLite `prepare` (3.1 s), `lstat`, `existsSync`, `readFileUtf8` and `parseFlow`, all under `listFlows`. Two traps reading that profile: `Profiler.start` itself blocks the loop for ~200 ms, so the first "stall" is the instrument; and an async function's continuation is sampled under the microtask, not its caller, so inclusive time per caller under-reports (`allFlows` showed 737 ms while its leaves held 13 s).

## The fix

- `runtime/src/shared/event-loop-turns.ts`: `yieldTurnIfDue(signal?)` gives the event loop a turn (`setImmediate`) once `TURN_BUDGET_MS` (20 ms) has passed since the last turn any loop gave, and throws the signal's reason once it aborts. Time decides, not a count: what an item costs depends on the instance.
- Used in `resolveSelection` (every visit, a dependency's included, with the run's signal), `countSelection`, `measureEntities`, `walkFolder`, `walkRoot`, the row-dump measure (`tableRowLines`, per row), the chat list (`listChatsInProjects`, now async, per page of 500) and `listFlows` (per Workspace and per flow).
- `withFlowListing` (`pack-flows.ts`, AsyncLocalStorage): one listing of the flows per estimate run and per export run (`launchExport`). Still never kept from one run to the next, which is what the old "do not cache" comment protected. `flowPacker.list` names explicit ids from the id and lists nothing.
- The run's `AbortSignal` now reaches `resolveExportEntities` and `countSelection`, so a run let go stops within a turn even in the resolve phase (before, only the sizing writer looked at it, after resolving).
- `backup.export.estimate.release` (operator.write, beside the estimate; `releaseBackupSizing` in `estimate.ts`; contract `ExportEstimateReleaseResponse` mirrored in the UI): the app keeps one WebSocket for every page, so a run kept going "while the connection that asked is open" never stopped when the tab closed. The Backup tab sends it with the request it estimated when it unmounts or Include secrets changes. It lets go only this connection's watch; another page of the same person on the same backup keeps the run.
- Past backups was never coupled to the estimate in the UI; it waited on the blocked gateway. Pinned by a UI test that lists past backups while the estimate never answers, and a runtime test that times `backup.export.list` asked every 50 ms during a sizing.

## Also fixed in the lane

- `backup.import.cancel` on an `applied` import returned ok and marked it `cancelled` though nothing is undone (and deleted its staging). It now refuses with `already_applied` ("This restore is already applied, so there is nothing to cancel.") and the record stays `applied`. The existing order is kept: one still holding something answers `hold_unreleased` first. `needs_attention` stays cancellable once live: the Restore tab's Start over cancels it (its phase is `failed` there), and the existing test pins that.
- The restore list named a project's home "Project default Workspace for <uuid>". The export now writes "The home Workspace of <project name>" (`homeWorkspaceReason`, `manifest.ts`), and the preview names an older backup's home from its own list of projects (`readableDependencyReason`). The planner's own reason for a home it adds reads "required by the project <name>".

## Not done, and why

- Two tabs of the same person estimating different backups (one with Include secrets ticked) still displace each other on every poll, by design ("one person keeps one sizing going over all of their connections", pinned in `backup-instance-scope.test.ts`). Same backup in two tabs is one run (pinned in the new test). Left as is: changing it reverses a deliberate rule.
- An applied import's staging was never deleted by anything once cancel refused it (cancel was the only path, and the UI never sent it for a finished restore). Done as a follow-up at {a80}'s request, below.
- `docs/technical/reference/rpc-methods.md` is generated (`generate-rpc-methods.py`), so the new method is not hand-added there.

## Follow-up: an applied import's staging is deleted

{a80}'s ruling, 2026-10-02: "an applied import's staging files are deleted once the apply has succeeded (and the cleanup timer removes any left from earlier applied imports), keeping the record; a failed or needs_attention import keeps its staging as now."

What stayed in `backups/imports/<id>/` after a restore: the parts' index (`.staging.json`, each part `consumed`), `manifest.json` and the master-manifest sidecar, `extracted/` (what the preview and the apply read out of the parts, which can be large), and `.incoming/`. The parts themselves were already deleted as they were read (`markPartsConsumed`). Nothing reads the staging once an import is applied: status reads its parts only while it receives them (`listImportParts`, empty once the folder is gone), the preview and the hold live in the record's `restoreJson`, a full restore's own files wait under `.restore/<id>` (state dir) and `.restore/<id>-held`, and Go live and the rebuilds read those and the record.

- `discardAppliedImportStaging` / `discardStagingOfApplied` (`import-staging.ts`): delete the staging of an import whose status is `applied`, with the async `rm` (an older import's extracted entries can be gigabytes, and `rmSync` would hold the loop), then set `backup_imports.stagingClearedAt` (`markImportStagingCleared`). A failed delete is a log line (`applied-staging-discard-failed`) and leaves the marker unset, so the sweep tries again.
- Called at the end of `applyImport` (a merge or chosen items: `applied` at once, in the running gateway, outside any boot).
- First cut (`136498a7b`) also deleted in `reconcileRestoreAfterBoot` and swept in the backup cleaner's five-minute loop, which runs at boot. Operator ruling relayed by {a80} the same day, verbatim: "it must NOT run every 5 minutes or at boot. Rules: (1) irregular cadence, never more often than every 20 minutes (e.g. 20 min plus random jitter of up to 10, re-drawn each time); (2) nothing during boot: the first pass only after the gateway has been ready for a while (at least the first interval), never in the boot path; (3) no CPU or disk work when there's nothing to do: decide from a cheap database check (e.g. applied imports whose staging hasn't been cleared, with a cleared marker on the record), so a normal pass touches no folders at all." Scope: the staging sweep only.
- So now: `applied-staging-sweep.ts`, started beside the backup cleaner in `install.ts`'s `backup:ttl` boot step but only as a timer. A self-rescheduling `setTimeout` (unref'd) through `runPeriodicTask("backup-applied-staging-sweep")`, the same pattern as `fold-unindexed-sweep.ts`; there is no sequential maintenance scheduler (#404 is still the note in `server-constants.ts`, and e8f81c6d4 built the instrumented seam, not a scheduler). Each wait is `20 min + floor(random * 10 min)`, drawn afresh. A tick passes only when the warm-up state is `ready` and its `finishedAt` is at least 20 minutes old (`gatewayReadySinceMs`, `infra/boot-window.ts`); otherwise it reschedules. A pass runs `SELECT id FROM backup_imports WHERE status = 'applied' AND stagingClearedAt IS NULL` and, with no row, returns without loading the staging module or touching the disk.
- A full restore's staging (applied by its restart, inside the boot) and every import applied before this change are the sweep's: the first pass at least 20 minutes after the gateway is ready deletes them and marks them.
- The backup cleaner keeps its five minutes and its boot pass, unchanged: it ends exports a restart cut short (a `building` export with no run must be failed at boot, or the tab shows "Preparing" for up to half an hour) and deletes expired sets soon after their TTL. Only the staging sweep moved.
- Control runs: putting the boot-path delete back (an awaited `discardStagingOfApplied` in `reconcileRestoreAfterBoot`) fails the full-restore test ("expected false to be true"). An un-awaited one did NOT fail it: the delete did not land before the end of the test, so a control of an async side effect has to await it, or it proves nothing.
- `backup-transport.test.ts` pinned the old behaviour ("consumed" parts listed after an apply); it now pins the folder gone and the record applied.

## The rc-284 battery red: a refused pull's import reopened as uploading

`backup-move.test.ts` › "refuses the move by name when a part in a rolling window turns out too large" failed once on rc-284 (51246130e): `expected 'uploading' to be 'failed'`. Not from the turn changes: a lost update in `import-staging.ts` that main has too. `stageReceivedPart` reads the import record, then awaits (identify, checksum, rename, index write) and `settle` wrote `rec.status` back with the counts. When the pull refused the move in that window, `move/target.ts` `end()` set the import `failed`, and the part being counted in put it back to `uploading`, for parts that would never come (the Restore tab would wait forever). Fix: `settle` reads the record again after its awaits and writes the current status; the only transition it makes is still `uploading` to `staged`. `refreshStagedImport` (after an unlock) goes through the same `settle` and gets the same protection.

Deterministic test, no sleeps: `backup-transport.test.ts` › "a part counted in while its import is closed" mocks `./prepared-set.js` so a one-shot hook runs inside `sha256File`, between the record being read and the count, and fails the import there. On main `818a86116` it fails with the battery's exact message; with the fix the import stays `failed` and the next part is refused `import_closed`. Repeat runs, through heavy.sh: the battery's test alone 12 out of 12 green on the lane before the fix, and the whole move file 8 out of 8 green on main and 8 out of 8 on the lane with the fix. The window is a few milliseconds of a part's checksum and index write, so repetition on an idle box does not show it; the forced interleaving does, on main as well.

## Tests

- `runtime/src/backup/estimate-event-loop.test.ts` (new): the event loop never waits 150 ms while a backup of 40 flows among 100 Workspaces is sized, and Past backups is answered meanwhile (fails before at 764 ms); flows listed once per run (fails before: 243 listings); release stops a run at once; two pages share one run until the last lets go; the release over the gateway.
- `backup-import-background.test.ts`: refuses to cancel an applied import (live after Go live, and one that never held anything), status stays applied, no `import.cancel` audit row. Mutation (check removed) fails it with "expected 'cancelled' to be 'applied'".
- `platform-tests/unit/backup-project-default-workspace.test.ts`: the home is named by its project in the restore list, older backups included.
- `ui/src/test/backup-tab.test.tsx`: release on unmount with the estimated request, release of the old request when Include secrets changes, Past backups listed while the estimate never answers.
- Pins updated: `method-scopes.test.ts`, `registration-order.json`, `platform-tests/unit/backup-gateway-rpc.test.ts`, and `runtime/src/backup/backup-state.plugin-graph.test.ts` (it counts `registerBackupGatewayMethods`' handlers, 27 with the release). That last one was missed at first and reported red by {a80}: a new backup gateway method has four pins, and the way to find them all is to run every test file that calls `registerBackupGatewayMethods` (11 runtime files plus the platform RPC surface), not the files the change touched.
- Applied staging (`backup-import-background.test.ts`): the merge test (staging gone and marked cleared, record and audit kept), the full restore test (staging kept through the boot, still there after Go live, then deleted and marked by a sweep pass), the rollback test (a failed import keeps it: the inverse pin), and "is deleted by the applied-staging sweep when an earlier applied import left it, and only then".
- Sweep schedule (`applied-staging-sweep.test.ts`, fake timers): waits are 20 to 30 minutes and differ; no pass for three hours while not ready, none 15 minutes after ready, the first at 35; passes at least 20 minutes apart with more than one distinct gap; started three times, one timer. A pass with nothing to do (an applied import already cleared, failed, needs_attention and previewed imports) makes zero calls into `node:fs` or `node:fs/promises` (every function wrapped and counted through `vi.mock`), and the same counter sees the calls when there is a folder to delete.

Harnesses (lane-local, `.local/bkstall/`): `zzbkstall-profile.test.ts` (fixture plus loop sampler plus CPU profile attribution, env `BKSTALL_CHATS`, `BKSTALL_WS_FILES`, `BKSTALL_FLOWS`, `BKSTALL_EMPTY_WS`, `BKSTALL_NOPROF`, `BKSTALL_OUT`), reports `noprof-flows-before.txt`, `noprof-flows-after.txt`, `profile-flows.txt`.

## Related files noted at capture

Quick corrections made: `runtime/assets/skill-data/backup-restore/SKILL.md` (`applied` row), `docs/technical/subsystems/backup-restore.md` (estimate paragraph, cancel and staging sentences, method list). Obvious related nodes: an internal note (now filed under `engram/events/2026/10/`; F3, the sizing's single flight and connection watch), the event-loop stall history in an internal note and an internal note.

## Current retrieval

- [the backup size estimate: accuracy and event-loop stalls](../../../concepts/problems/backup-sizing-estimate-and-event-loop-stalls.md)
- an internal note
