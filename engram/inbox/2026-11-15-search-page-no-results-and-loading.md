# Search page: No results on every tab, the delayed "Searching...", and the folded chat result's design pass (2026-11-15)

Operator (Frank): "no results should show when none - jobs doesnt do that, it just shows the same page it was on." He also asked for a design pass on the new folded chat results and for the loading state to follow the house rule (a 300 ms delay or a skeleton, the last results kept while a refresh runs).

## What was wrong

- Every tab except Chats shares one render path in `ui/src/pages/Search.tsx`, and Chats has a second that does the same things. There is no path of Jobs' own. With a well-behaved index every tab already said "No results" for a settled empty answer, which was reproduced in a real browser against a stand-in gateway before anything was changed. The Jobs-only cause was not found; Jobs, Files and Agents behave alike.
- `useSearch` (`ui/src/gateway/jobsApi.ts`) keeps the last query's results while the next query runs, on purpose (the scope key excludes the query text, so typing does not flash empty). Two things followed from that, and they are the shared cause of "the same page it was on":
  - While a search is in flight the old hits stay at full strength. The only cue was a small "Searching..." that showed at once and was gone again, so a slow search (the indexer admits a query within 4 s, then sheds it) read as the page it had been.
  - When a search failed, `setResults` was never touched, so the earlier query's hits stayed under the red "Search failed". Reproduced: the page showed the error and three jobs for a different query.
- A search that was in flight when the box was cleared was not retired (the empty-query branch did not bump the sequence number), so its late answer could land in the hook after the page had gone back to browsing.
- Why Jobs more than the others is unproven. The likeliest reading is that a query for a chat topic finds no jobs, so Jobs is where an empty answer is most common, and dev-host's indexer was running the v6 full reindex that day, which is when slow and shed searches are most likely. Not verified against dev-host.

## What changed

- `useSearch` returns `answeredQuery` (the query its results answer), drops its results when the request fails, and retires the in-flight request when the box is cleared.
- `ui/src/components/search/SearchStates.tsx` holds what the results area says, for every tab: `SearchingStatus` (an always-mounted `role="status"` that fills in only after `LOADER_DELAY_MS`), `SearchResultsSkeleton` (after the same delay, only when there is nothing yet to keep), `SearchError` (alone) and `SearchNoResults` (titled with the query the hits answer, so it never names a query still being typed). Both render branches use them; the skeleton delay was 400 ms and is now the constant.
- Held over an empty answer, "No results" stays up through the next search instead of blinking to a blank page.
- `aria-busy` on the list of result rows while a search runs (not on the area that holds the status region, which a busy ancestor can keep a screen reader from announcing). The Chats tab says "No results for ..." like the others; its pinned and unread filters are named in the description instead of the title.
- `ui/src/lib/search-scopes.ts` owns the scope list (`SEARCH_SCOPES`), so the test runs once per scope the page defines and a new scope fails it until it answers the same way.
- The folded chat result (`4905d422db`) now follows the skills: its head says Chat, not the Message of whichever hit ranked first; rows tint on hover instead of dimming their text with `opacity` (their chips step to the page tone so they stay visible on the tint); the arbitrary 11 and 13 px sizes and the 60 per cent alpha text are the scale's `text-xs` and the muted colour; "N more from this chat" is a compact ghost button (h-8, 44 px on a touch screen, a chevron on the hits' own left edge) inside the indented list, and it hands the focus to the first hit it brings in, since pressing it removes it; the match highlight is one shared class with an opaque dark fill.
- `dev-cards/gallery-search.*` runs the real Layout and Search page over a stand-in gateway whose `search.query` answers fixtures, and its shooter prints the 300 ms measurements. Tests: `search-no-results-every-tab.test.tsx` (the rule, once per scope), additions to `search-scope-race.test.tsx` and `search-all-results-grouping.test.tsx`.

## Not changed, on purpose

- The Chats tab's own result list (`buildChatSerp`, the "+N more messages" button that opens the chat) is older, is not from the folding commit and does a different thing, so it keeps its look. It still has the plain-text button and the 13 px text, and is the next place a design pass should go.
- The grouping and the debounce logic are as they were.

## Curation follow-up

Quick corrections made: `dev-skills/ui-design/SKILL.md` (one line on results areas), `runtime/assets/skill-data/ui-header/SKILL.md` (the Search page's behaviour). Obvious related nodes: an internal note.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
