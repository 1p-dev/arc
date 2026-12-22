> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# context_search: ranked `limit`, the raw-only note, the chat snippet line and three nano-loop lines (2026-09-29)

Lane `{csd}` (context-search-diag), branch `lane/context-search-diag` from `dca85f772`. The trigger: on dev-host an agent asked "what happened this week" ran a ranked `context_search` and a raw one in parallel, then overstated completeness from truncated snippets. Asked for platform diagnostics, it named four things; the operator added a fifth. No chat content was read for this lane.

## Ranked mode honours `limit`

`limit` was in `RAW_ONLY_PARAMETERS` (`runtime/src/search/context-search-ranked.ts`), so a ranked call carrying it got "Ranked mode ignores `limit` (raw only).", which reads like an error, and the schema described `limit` as a "top-level result cap" without saying only raw took it.

- `limit` is in `RANKED_SEARCH_PARAMETERS` now. It caps the rows shown after ranking: `Math.min(MAX_SHOWN, resultCap(limit))` goes to `selectShown`, and `selectBelowThreshold` takes the same cap under its `floorRows`. It never widens the fan-out (the provider caps stay `RANKED_SOURCE_CAPS`) or the ten-row list.
- `resultCap(limit)` in `context-search-shared.ts` is the one rule for both modes: floored, never below 0, `undefined` unless a finite number. Raw's `perBucketLimit` reads it too; for any finite number that is exactly what `allocateGroupedSessionResults` already did (`Math.max(0, Math.floor(limit))`). The one raw change: a non-finite or non-number `limit` now means the default cap, where NaN used to mean no cap at all.
- Ranked `limit` under 1 shows no row, as raw's does, and the list says so (`LIMIT_ZERO_LINE`: "`limit` is under 1, so no row is shown; raise it or leave it out.") instead of "None of them scored high enough to show." The ranker still runs. Rejecting the call up front was the other option; it was not taken so the two modes read `limit` the same way.

## The note for the other raw-only parameters

`timeout`, `types`, `verbose`, `detail`, `relaxed` stay raw-only. The note (`ignoredParametersNote`, exported now) reads as information: "`types` is raw-only; this ranked search ran without it.", plurals and unknown names handled ("`bogus` is not a search parameter"). Still once per parameter per session (`context-search-explained.ts`), still never a failed call (operator ruling). Each raw-only parameter's schema description ends "(raw only; ranked ignores it)", and `raw`'s description no longer repeats the list.

## Raw as a hedge

One sentence in the tool description: "`raw: true` is a second step, only after a ranked search missed or for an exact lookup or catalogue sweep; never run it alongside a ranked search as a hedge." And in nano-loop, the existing sentence on reaching for raw ends ": a second step, never a hedge run beside a ranked search." The general parallel-call rule is untouched.

Tool surface pins (`platform-tests/unit/context-search-tool-surface.test.ts`): description 501 to 659 bytes, parameters 3338 to 3486.

## The chat snippet line in raw output

`CHAT_SNIPPET_LABEL` in `context-search-format.ts`, the twin of `FOLD_SUMMARY_LABEL` and emitted the same way: once per result set, after the Fold line and before the groups, when any hit is a full-text chat hit. "Chat hits are truncated snippets of the matching messages, not the chat: open it with oc_sessions_history before quoting it or saying that is all that happened." The chat types are `FULL_TEXT_CHAT_TYPES` in `context-search-shared.ts` (`session`, `session_message`, `compaction_report`), which `buildFts5SessionLocator` now reads too. A chat hit with no session key, filed under `[fts5:session_message]`, still counts. Ranked output carries neither line: its rows are pointers and it has its own "Labels are shortened" note. The raw pin (`context-search.raw-pin.test.ts`) carries the line in `everySource`, `twoQueries` and `sessionsWithDetail`.

## Relevance, in the loop (operator)

The operator first asked for a line in the ranked result's header and half a sentence in the tool description saying the results were scored independently for relevance, then changed it before anything was written: one line in the nano skill that owns search, so it is core. nano-loop: "**Ranked rows are your primary material.** An independent ranker scored each one for relevance to your brief, not for accuracy: work from them, and open a record before quoting it." Relevance, never accuracy: the ranker judges fit to the brief, not whether the content is true or current.

## Absence as evidence

Day and event notes are written after the fact (Engram's sleep pass writes `memory/events/...` routes, sparsely, and often the next day). nano-loop, after "Using the rows": "**Day notes lag.** Day and event notes are written after the fact, often the next day: check that day's chats (`oc_sessions_list`) and cron runs (`oc_cron`, action `runs`) before saying nothing happened." No other skill describes day notes to agents, so this is the one home.

nano-loop grew 444 bytes in all. No nano skill has a snapshot or length test; `build-skills-index.mjs` validates the tree.

## Docs and skills kept in step

`player-one-context-search` (ranked call shape and parameter list, the new note, the chat line under "Reading a raw result", `limit` in the raw parameter list), `search-router` (it still said a ranked call carrying a raw-only parameter was refused, stale since the operator ruling), `docs/technical/memory/search.md`.

## Current retrieval

- an internal note
