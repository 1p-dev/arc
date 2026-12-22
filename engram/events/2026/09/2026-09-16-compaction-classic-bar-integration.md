# 2026-09-16: the Classic compaction bar on the episode component

Lane compaction-classic-component (UI), on lane/compaction-event-sequence. The operator-selected Classic bar from `.local/demos/compacting-bar` is now the body of `ui/src/components/chat/CompactionEpisodeCard.tsx`, ported to React on Canvas 2D with no new dependency; the maths and the engine (one clock per mount) are `ui/src/lib/compaction-bar.ts`. Design record: an internal plan

## Decisions worth finding again

- The boundary marker pi writes (`type:"compaction"`) is folded onto its episode row (`compactionEpisode.compactionEntryId`) and the marker row is dropped, because the episode's result state IS the divider (squiggles, figure, expandable report). `attachCompactionCompletions` stamps `compaction.episodeKey` on the marker (the operation id of the `running` edge that preceded it, or `entry:<id>` of the completed edge it was paired with when the lifecycle carries no operation id, as in transcripts older than the join key); the fold claims a marker wherever it sits. Operator constraint: this is UI-side only, two entries on disk and one element on screen; nothing the runtime writes changes, because a rewritten session breaks the prompt cache. A boundary no live episode claims still renders `CompactionDivider`. `thread-navigation.ts` resolves a folded boundary to the card, which carries the boundary's `data-entry-id`.
- The episode's own marker does not retire an open episode: it lands an instant before `completed`, and the old staleness rule would have flashed the bare divider between the working bar and the result.
- Stopped, failed and skipped end in the plain badge with no squiggle: no boundary exists for them.
- The report loading moved to `ui/src/lib/compaction-report.ts` (hooks and types) and the panel markup to `CompactionReportPanel.tsx`; the divider and the episode card share both.

## A trap: the converter cache did not see the derived episode

`convertToThreadMessages` caches per entry on a fingerprint of the row's own data. The episode is derived from LATER rows, so the request row's fingerprint never changed when `running` or `completed` landed, and the cache kept serving the "compacting" snapshot after completion. The earlier fold tests stepped around it by using fresh ids per scenario (planning section 7, item 7 called it a test trap; it was a production bug for every live phase change). The fingerprint now includes `compactionEpisode` (state, boundary id, completion). Rule: anything derived from OTHER rows and attached to a row must be in that row's fingerprint.

## Verification

`ui/src/test/compaction-bar.test.ts` (18), `compaction-episode-card.test.tsx` (12), `compaction-episode.test.tsx` (16), `system-message-timeline.test.tsx` (12), `message-converter.test.ts` (80) and the wider 25-suite batch; the UI production build; a Playwright pass against a temporary fixture page (screenshots under `.local/demos/compacting-bar/integration/`, not tracked) proved one shell and one canvas across requested, working and result in a real browser, with widths 264, 686 and 344 and the transitions animated between them.

jsdom has no canvas: `ui/src/test/compaction-bar-doubles.ts` stubs `getContext`, `animate`, `requestAnimationFrame`, `matchMedia` and `document.hidden` for the bar's tests. Without the canvas stub every test that renders the episode card prints jsdom's "not implemented" error.
