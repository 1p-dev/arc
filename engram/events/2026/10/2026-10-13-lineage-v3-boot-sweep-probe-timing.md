> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The lineage v3 boot sweep runs 60 s after boot: a probe right after a deploy sees stale depths (2026-10-13)

## The behaviour

The helper-chat lineage sweep fills `rootKey`, `leadKey`, `depth` and `chatKind` on session projection rows that predate them, and since v3 corrects filled rows that the chain across the whole store disproves. It runs once per install per sweep version, in bounded chunks with a yield between chunks, and writes a done marker so later boots cost one meta read; a reindex re-arms it.

It does not run at boot. `runtime/src/gateway/server-startup.ts` starts it on a timer, `LINEAGE_BACKFILL_BOOT_DELAY_MS = 60_000`, to stay clear of the boot tail. Harness gateways that skip channels skip it.

## v3 (78adfb118, 2026-10-13)

`runtime/src/sessions/session-lineage-backfill.ts`, keys `session_lineage_backfill:v3:cursor` and `:v3:done`. v2 rooted a chat at any lead outside the chunk in hand and only ever filled empty rows, so a chain that crosses agents came out a level short for good: on dev-host, "REMOVE NOTES" sat at depth 1 under the coordinator job that opened it, and its four helpers at 2, though the job is itself a helper of a main-agent chat. v3 looks a lead up across the whole store and corrects a filled row the chain disproves. A new version key makes every install sweep once more; the second pass writes nothing. A row's own stamp that the live chain disproves is counted and logged, not overwritten.

## The trap

After a deploy that bumps the sweep version, the first minute of the new runtime still serves the old depths. A probe (the sidebar's team rows, the helpers map, a `sessions` read) taken right after the deploy shows the stale lineage and reads as "the fix did not work". Wait for the log line `lineage backfill: N row(s) projected (M corrected) from S in C chunk(s), Xms`, which appears only when the sweep did some work, or at least 60 s plus the sweep's own time, then probe. The build identity check of AGENTS.md still applies.

## Current retrieval

- [Session index](../../../concepts/projects/session-index.md) (helper-chat lineage and its backfill sweep)
- The UI that shows the depths is recorded in the dated note `2026-10-13-sidebar-team-anchor-opened-by`.
