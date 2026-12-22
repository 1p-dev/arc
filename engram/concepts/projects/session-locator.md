---
created: 2026-08-08
updated: 2026-08-08
---
# Session locator and turn index

Durable, memory-bounded navigation for chat transcripts. The programme replaced
positional chat references (the old positional `message_index` and `?msg=` DOM
ordinal) with durable entry locators, added transcript-stamped turn numbers,
bounded entry/turn history windows, durable compaction-report storage and
retrieval, gateway-backed v4 search rows, entry-anchored UI navigation,
sessions.db title authority, and native gateway transcript mutations.

Delivered by a seven-plan concurrent programme on the shared `main` tree,
2026-08-02. Full verbatim detail lives in the day log an internal note;
the design and decomposition live in an internal plan
and an internal plan (coordinator README, LOG.md, seven sub-plans) at
the repo root. Closely related: an internal note, [[session-index]],
an internal note.

## Locator model and locked wire contracts

- The durable navigation coordinate is `{ sessionKey, entryId, ts }`. `ts` and
  all `att`, `aroundTs`, `entry_ts` and report-range timestamps are epoch
  milliseconds even though Pi JSONL timestamps are ISO strings (converted once
  at index time).
- Paging coordinate is `seq` plus `lineage`. `seq` is dense-positional per
  generation; `lineage` (a UUID minted per full rebuild) rotates on any rewrite.
  A cursor from an old lineage after a transcript rewrite is rejected in both
  directions; the caller must restart from a durable entry marker.
- URLs use `at=<entryId>` with optional `att=<epoch-ms>`. Agent citations use
  `session:<sessionKey>@<entryId>`.
- Transcript JSONL stays the content authority. Player One DB holds disposable
  locator/report projections plus restart-safe repair cursors; sessions.db owns
  saved title/provenance; the chat catalogue mirrors title and UI metadata.
- All new locator, report-index and catch-up writes are fail-open and
  event-silent. Existing title and mutation events are unchanged.
- No fleet scan at boot. Cold locator/report repair uses staggered durable
  slices; search v4 is the only fleet-wide rebuild and is resumable.
- Hard constraints from the operator: memory-bounded everything (transcripts can
  be 500 MB, never materialise one), and no Pi fork (public API plus existing
  audited seams only).

## Pi entry-id facts (verified, worth keeping)

- Pi 0.82.0 entry ids are 8-hex random UUID slices, unique per file only.
  Preserved by fork (byte copy, so parent and child share ids), by
  `truncateSessionAfterCompaction` (survivors keep ids, re-parented) and by
  plugin delete/rewind (survivor byte copy). Remapped by
  `runtime/src/agents/pi-embedded-runner/transcript-rewrite.ts`, which
  re-appends the suffix with fresh ids and maintains the old-to-new map in
  `rewrittenEntryIds`.
- Because Pi suffix rewrite is physically append-only, the abandoned raw
  entries stay in the JSONL. A later unrelated full rebuild re-parses the old
  ids, so the resolver must consult `entry_aliases` before accepting any direct
  old-id offset (chase aliases first, then pick the newest mapped id). Alias
  chasing only after a direct miss can return the abandoned branch.
- Pi `custom` entries (`type:"custom"`) occupy no `seq` slot
  (`classifyTranscriptSeqEntry` returns null), are excluded from LLM context,
  survive load/rewrite/migration and `truncateSessionAfterCompaction`. They are
  invisible to seq paging and need a seq-bearing anchor for UI navigation.
- Reset archives the transcript to `<id>.jsonl.reset.<ts>` and continues under
  the same key, so neither sessionKey nor sessionId identifies a generation.
  Per-entry timestamps are the practical generation fingerprint.

## Player One DB storage

Locator/report DDL landed at Player One DB schema **v32**
(`SESSION_LOCATOR_SCHEMA_VERSION`, `runtime/src/player-one-db/schema.ts`); report
repair state at **v33**, report prune at **v34**. The overall
`PLAYER_ONE_DB_SCHEMA_VERSION` has since advanced past the programme (v35 context
projection source, v36 audio transcript checkpoint) through unrelated work, so
do not treat 34 as the current head.

Tables (all in gateway-owned 1p.db, not orchestration.db):
- `entry_aliases` `(sessionId, oldEntryId) -> newEntryId`, retaining a bounded
  old-to-new-to-newer chain plus the original locator timestamp on the first
  alias row.
- `session_turn_state` (turn high-water latch, allocated under `BEGIN IMMEDIATE`).
- `session_locator_state` (durable catch-up cursor; v33 added byte/file/skip-line/
  retry state and a generation-aware prune fence; v34 added `reportPruneSessionId`
  and `reportPruneThroughRowId`).
- `compaction_reports`, listed via `idx_compaction_reports_created_at(createdAt DESC)`.
- `chat_history_offsets` gained nullable `entryId TEXT` and `turnNo INTEGER` plus
  `idx_chat_history_offsets_entry_id(sessionId, entryId)`; existing DBs get the
  columns through `ensureChatHistoryColumns`. The disposable offsets schema in
  `runtime/src/gateway/chat-history-index.ts` advanced from v6 to v7 (writes
  `parsed.id` to `entryId` and positive integer `message.openclawTurn` to `turnNo`).

## Gateway read surfaces

Native READ RPCs (registered in `runtime/src/gateway/server-methods.ts`):
- `chat.history.page` (`server-methods/chat-history-page.ts`): entry-centred and
  turn-range windowed reads plus bounded tail. Mutually exclusive
  `aroundEntry { entryId, ts? }` and `turnRange { from, to }`. Every returned real
  message carries `__openclaw.id`, `seq`, epoch-ms `ts` and optional `turnNo`.
  Typed misses are `summarised`, `gone` or `unindexed`; no silent tail fallback.
  Returns additive `resolvedEntryId` on a successful alias-aware window; a found
  id with the wrong timestamp returns `gone/timestamp_mismatch`.
- `chat.reports.list` (`server-methods/chat-reports.ts`): one session's derived
  compaction reports without pagination, or cursor-pages all reports for
  operator UI/CLI callers only.

HTTP (`runtime/src/gateway/sessions-history-http.ts`):
- `GET /sessions/:sessionKey/history` keeps operator-token compatibility and also
  accepts an API key scoped `history.read`; supports forward `after` reads and
  returns `rev`, `lineage`, `totalCount`, `latestSeq`.
- `GET /sessions/catalog` and `GET /sessions/:sessionKey/reports` accept only
  `history.read`. A `completions`-only key is refused on every reader route.
- The catalogue pages `SessionStore` rows and resolves headers through the exact
  bounded `getIndexHeadersBySessionIds` point lookup; missing headers use a
  stat-derived revision without rebuilding or reading transcript content. Titles
  come from the sessions.db authority projection; `excluded` from the typed Trash
  query.

Service credential: `ensureHistoryReadServiceApiKey({ knownToken? })` in
`runtime/src/gateway/session-locator-history-credential.ts` provisions the
reserved `search-indexer history reader` key (only `history.read`, plaintext
exposed on creation only). The search indexer authenticates with a
gateway-owned credential file, rereads it per request so rotation needs no
restart, and never opens transcript JSONL, sessions.db, 1p.db or Trash
directly. Never hand the shared operator token to a secondary service: it
authorises `tools-invoke-http` (arbitrary tool invocation).

Bulk header accessors (persisted-headers only, never `ensureFresh`/stat/rebuild):
`listIndexHeaders(cursor, limit)` and `getIndexHeadersBySessionIds(sessionIds)`
(dedups in input order, clamps to 4096, chunks SQLite `IN` at 256, returns only
found rows with non-null lineage).

## Agent tools

- `sessions_history` (`runtime/src/agents/tools/sessions-history-tool.ts`): a
  deterministic raw transcript reader over `chat.history.page`, not a
  summariser. Supports durable `aroundEntry` discovery, lineage-bound paging
  either direction, inclusive `range`, `turnRange`, bounded tail `limit`,
  caller-selected `maxBytes` up to 80 KiB, and optional metadata toggles.
  Around-entry results expose older and newer cursors; range results expose the
  exact unconsumed `{ from, to, lineage }` when a guard ends the page. Presents
  bounded reads as compact chat text by default (`User`/`Agent` labels, seq +
  entry id + turn + timestamp coordinates, continuation header); typed system
  records hidden unless `includeSystem: true`; `format: "json"` preserves the
  structured response. The compatibility HTTP invocation name stays
  `oc_sessions_history` while an agent trace records the loaded native tool as
  `sessions_history`.
- `session_reports` (`runtime/src/agents/tools/session-reports-tool.ts`): single-
  session report listing with inline report text and navigation ranges,
  credential redaction and an independent byte cap. Empty is valid pre-rollout.

Paging gotchas: `capArrayByJsonBytes` retains the newest suffix, so forward
pages and ranges must reverse before capping and restore order afterwards.
Continuations derive from the first and last messages actually returned when the
tool-level cap drops data, never from the gateway's pre-sanitisation
`throughSeq`. An around-entry page must retain its resolved anchor after
capping, restarting the capped forward slice at the anchor if needed. Legacy
transcripts predating durable turn stamping return `unindexed` with reason
`legacy_turns_unlabelled` (never `gone`, because the data still exists).

## Turn stamping

Qualifying external-user records get monotone `openclawTurn` stamps at the
guarded persistence boundary (after transforms and `before_message_write`).
`runtime/src/sessions/external-user-input.ts` is the shared classifier: it
excludes `internal_system` provenance, typed `openclawSystem` entries, runtime
synthetic markers and tool-result user payloads. Ordinary stamps are stored as
`message.openclawTurn`; Pi's public `appendCustomMessageEntry` exposes extension
metadata only through `details`, so displayed mid-turn custom records use
`details.openclawTurn` and offsets v7 reads both shapes.

`runtime/src/sessions/turn-stamping.ts` allocates through `session_turn_state`
in a short `BEGIN IMMEDIATE`, using a bounded 256-entry parent-chain tail for the
surviving maximum and retry evidence (never materialising the transcript). Retry
identity reads `idempotencyKey` then `clientMessageId`. The latch is the maximum
of stored-next and surviving tail, so a rewind cannot lower it; when absent it
derives a conservative one-time base from indexed `role='user'` rows. Legacy
records stay unlabelled, no number is guessed or reused, allocation failures fail
open (input appended unstamped). Slash commands count once (fix #278 routed the
canonical session key to that append path).

## Compaction reports

**Current (as of triage 2026-08-08):** the derived `compaction_reports` cache is
populated write-through from the native Pi `type: "compaction"` transcript entry.
`parseCompactionReportEntry` / `upsertCompactionReportFromEntry`
(`runtime/src/gateway/compaction-reports-store.ts`) read `entry.id` as
`compactionEntryId`, `entry.summary` as the report text, `entry.details.operationId`
(falling back to `compactionEntryId`) as the key, the covered range from
`entry.details`, and `entry.timestamp` as `createdAt`. The compaction pipeline in
`runtime/src/agents/compaction.ts` produces
`PlayerOneCompactionArtifacts { checkpoint, reportFragments, reportStatus: "valid" | "reportless" }`;
`runtime/src/agents/compaction-status.ts` records
`reportStatus: "persisted" | "reportless"`. A reportless cycle skips truncation.
Report generation and lifecycle invocation belong to the concurrent compaction
programme; report-before-truncation ordering is the hard rule.

**Superseded (Plan 03 design, 2026-08-02):** the original writer was a public
`appendCompactionReport({ sessionManager, sessionKey, operationId, compactionEntryId, coveredRange, report })`
in `runtime/src/agents/compaction-report.ts`, appending a separate `custom`
JSONL entry with `customType: "openclaw.compaction_report"` and no top-level
message field. That file, that exported symbol and that customType string are
absent from the current tree; the report now travels on the compaction entry's
own `summary`. Treat the note's writer contract as history.

Store accessors (current): `getCompactionReport(sessionKey, operationId)`,
`listSessionCompactionReports(sessionKey)`, keyset-cursor
`listCompactionReportsPage(...)`, and
`getCoveredRangeForEntry(sessionKey, entryId, entryTs?)` (exact first/last id
match without a timestamp; an interior locator matches only when its epoch-ms
timestamp lies in the stored inclusive range; a missing timestamp never guesses).
`repairSessionReports(sessionKey, transcriptPath)` is synchronous and fail-open,
called once by the history index after its per-session rebuild transaction
commits, reading a stable snapshot in 256 KiB chunks and staging valid reports in
a temporary SQLite table so memory stays bounded by one chunk. The prior plugin
`compaction.summary` RPC (whole-file scan per call) was retired when
`compaction_reports` landed; UI compaction-divider reads moved to
`chat.reports.list`.

## Native transcript mutations (Plan 07)

`chat.fork`, `chat.deleteMessage` and `chat.rewind` moved from plugin gateway
registrations into unshadowable native handlers in
`runtime/src/gateway/server-methods/chat-mutations.ts`; RPC names, parameters,
fallbacks and payloads are unchanged. The shared bounded-memory tree
implementation moved to `runtime/src/sessions/transcript-tree.ts`. All three run
in the canonical session lane so a JSONL rewrite cannot race a live Pi
SessionManager. Atomic writers publish through the transcript mutation registry
only after the write/rename completes: fork publishes `replace`, delete and
rewind publish `rewrite`. Survivor entry ids are unchanged, so these invalidate
for repair rather than emitting entry-id remaps. Fork writes the sessions.db row,
authoritative system title, Project inheritance and catalogue activity, suppresses
the intermediate title notification and emits exactly one legacy
`{ action: "fork" }`. The plugin now retains only `chat.deliveryStatus` and
`chat.appendMessage` in `registerChatRpcs`. Title seeding for forge and flow-editor now calls
`seedAuthoritativeSessionTitle` (imports a protected legacy cache title first,
writes a `system` title only when authority is untitled); the temporary
`session_index.setTitle` alias and `sessionIndexSetTitle` helper were removed.

Beware: truncation rewrites via temp+rename while the live SessionManager stays
open, so appends through that manager after the rename go to the unlinked inode.
Order any locator/report writes before the truncation block.

## Mutation remaps and catch-up

The mutation bus exports `SessionTranscriptEntryRemap` (`kind: "entry_remap"`) and
`publishSessionTranscriptEntryRemap({ path, rewrittenEntryIds })`.
`rewriteTranscriptEntriesInSessionManager` publishes the complete old-to-new
suffix map after every replay. Remap observation is fail-open: clear certificate
trust, update matching offset rows to the newest ids, upsert alias rows. Truncate
invalidations carry `firstKeptEntryId` and
`removedRange { firstEntryId, lastEntryId, fromTs, toTs }` (epoch ms), retained
current-process only (at most 16 descriptors per path, 128 paths via
`findRecordedTranscriptTruncation`). Coordinator decision: no tombstone table, so
after restart an uncovered removal resolves as generic `gone` while
report-covered removal stays `summarised`.

One idempotent low-priority catch-up loop owns background enrichment:
`startSessionLocatorCatchupWorker()` schedules one 16-row slice per second on an
unreferenced timer; `stopSessionLocatorCatchupWorker()` cancels it. It enriches
only complete v6 offset indexes, reads the next 16 byte ranges after the durable
`session_locator_state.cursorSeq`, verifies the descriptor snapshot before and
after, and writes enrichment plus checkpoint in one short transaction
(`COALESCE` preserves existing ids/turns). State vocabulary is exactly
`unindexed | indexing | ready | stale | failed`; a changed transcript, offset
gap, record mismatch or header race becomes `stale` and resets the cursor.
`prioritizeSessionLocator(sessionKey, reason)` accepts `watched | surface |
resolver`. `readHistoryPage` reference-counts foreground reads by session id and
the worker skips a session while that guard is present. Progress is exposed only
through counters and DB state; no websocket/catalogue/transcript/mutation event.
A staggered report-repair lane (`runSessionCompactionReportRepairSlice()`)
alternates bounded 256 KiB slices, resolves cold paths through catalogue plus
SessionStore, and resumes after process-local state loss. Permanent deletion
seeds `reportPruneSessionId`/`reportPruneThroughRowId` inside the same
transaction that removes Trash/catalogue proof; readers hide the fenced rows and
the worker deletes at most 200 rows per slice before rebuilding the current
generation. A prune-blocked writer still appends authoritative JSONL and returns
`indexed: false`.

## Search v4 and UI navigation

Search index v4 keys session-message rows by `(session_key, lineage, seq, chunk_no)`.
Hits expose `lineage`, `seq`, nullable `entry_id`, epoch-ms `entry_ts`, optional
`turn_no`, `chunk_no`, `chunk_count`; the positional `message_index` column and
response field are removed. Session-message citations are
`session:<sessionKey>@<entryId>`; a legacy row without an entry id renders as
`legacy-session-message:<sessionKey>` with a `no entry locator` label so it cannot
be mistaken for a deep link. Cold reindex is a resumable paged catalogue sweep
(durable full-sweep cursor plus per-session rev/lineage/last-seq cursors); a
lineage change restarts that session from zero and drops the old generation.
Catalogue titles have an independent revision path, so a title-only change
restarts a bounded scan to converge FTS. Compaction-report storage is eventually
consistent with no independent rev, so reports are re-probed during an otherwise
unchanged session sync (delayed repairs can appear, later removals disappear,
without a transcript mutation). Replacing `message_index` was a lockstep
migration with live consumers (Search page links/sort, `context_search`
citations), not a legacy-link loss.

UI navigation is entry-anchored: it consumes the gateway's `resolvedEntryId`,
requires an exact returned timestamp when `att` is supplied, and observes the
exact thread viewport for the returned `msg-seq-<seq>` runtime card for at most
one second (no history retry, no network polling). The durable entry id stays the
resolver key. Compaction ids are first-class navigation targets and dividers
expose their exact entry id (fix #280). Idle heartbeats only fall back to legacy
`chat.history` when pager support is not advertised (fix #281).

## Living-doc corrections applied by this programme

- `session_index` lives in gateway-owned 1p.db (`schema.ts`), not
  orchestration.db; the orchestration.db copy is dead rollback evidence. Earlier
  an internal note and [[session-index]] framings that put it in orchestration.db
  were wrong and were corrected.
- Pi's bundled `docs/session-format.md` documents a `retainedTail` field on
  compaction entries that installed 0.82.0 does not implement. Do not design
  against it.

## Coordination and operator rules

- sessions.db stores the whole SessionEntry as one JSON blob and several run-loop
  sites persist turn-start snapshots wholesale, so any new authoritative
  per-session field must be a dedicated column written by its own SQL, never a
  blob field, or stale-snapshot writers revert it.
- Renames or metadata writes must not touch the sessions row `updated_at`: it
  drives recents ordering and freshness/reset policy.
- Dev-host owns the build for this workflow. Local checks stayed at focused Vitest and
  type-checks; remote UI/gateway deployment performed the build only when the
  changed component required it.
- Lease rule (from the dev-host regression incident): an idle host and zero visible
  fixtures do not transfer dev-host ownership. Only the owning coordinator's explicit
  LOG release after recovery, typed cleanup and health proof transfers the lease.
  A compaction campaign wrongly inferred release and deployed mid-gate, breaking
  exact-revision continuity; the release was retracted and checks re-locked to the
  verified descendant.
- Harness lessons: print redacted evidence from `finally` after recovery and
  cleanup, before rethrowing/asserting; a durable resume cursor must exist inside
  the declared capture window before a restart can prove resume (else record
  partial); keep container stop/restart inside exact-target `try/finally` and wait
  on the service ready endpoint. A Windows CRLF normalisation attempt on
  `ui/src/gateway/jobsApi.ts` once stripped line-final `r` bytes from words like
  `for`/`whether`; check carriage-return byte counts and the semantic diff after
  any normalisation rather than trusting command success.

## Status

The programme is closed. Local cross-plan acceptance and dedicated remote dev-host
acceptance are green for locator navigation, report retrieval, bounded region
projection, title persistence, cold search reconciliation (134k+ rows,
~60 MiB RSS high-water) and deterministic compaction continuation. Regression
sweep issues #276 through #282 were fixed and closed. Final live lock during the
sweep was gateway `1bc176ef8` and UI checkout `046e77583`. See
an internal note for the full verification and
regression record.

## History

- 2026-08-08: Folded nine session-locator inbox notes (plus the search-service
  gateway-reader note) into this concept. Verified schema versions (v32 locator,
  v33 repair, v34 prune; head now v36), table names, RPC/scope/tool names and
  covered-range signature against the tree. Corrected the compaction-report
  writer: the Plan 03 `appendCompactionReport` custom-entry writer
  (`compaction-report.ts`, customType `openclaw.compaction_report`) is superseded;
  reports now derive from the native `type: "compaction"` entry's `summary` via
  `parseCompactionReportEntry`/`upsertCompactionReportFromEntry`.
