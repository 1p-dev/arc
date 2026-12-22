> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# context_search: a file is its source AND its path (#774)

Date: 2026-09-24. Lane `{smallfix}` of coordinator `{a80}`.

## What was wrong

`deduplicateResults` (`runtime/src/search/context-search-rank.ts`) merged rows on the normalised path alone, and the identical-snippet branch's "same file" test used the same path-only check. Fold rows carry a path relative to their own Fold project, and Memory Spaces are engram-shaped, so `memory.md` in the caller's own Space and `memory.md` in a shared Space became one row: `mergeSameFileResults` kept the winner's path and the longer snippet, so one Space's text could sit under the other Space's path, tagged `fold:a+fold:b`. Reproduced through `handleSearchWithHits` with two Spaces on a real Fold fixture: one row, `fold:rex-mem+fold:team-kb`, the shared Space's hit gone.

## The fix

`fileIdentity(r, normPath)` = the FIRST `+` segment of the row's provider plus the normalised path. The first segment is always the row whose path the result carries (every merge writes `<kept>+<other>`), so a row merged by the first pass or by the other query angle still matches its own source. Keying on the whole provider string instead would stop a merged row from meeting its own file on the other angle; a mutation that does exactly that fails `reads a merged row's source from the tag it lists first`.

## Consequences, decided

- An FTS5 row and a Fold row naming one bare path are no longer one file. That pair does not occur in production (FTS5 workspace rows are `ws:<id> <path>`, FTS5 skills `skill:<key>`, the skills provider the skill name); only the #677 control pinned it, and it now uses two hits from one Fold project.
- Identical text in two sources still collapses to one row by the #677 rule. The survivor keeps its own path and score, and its tag names both sources, survivor first.
- MCP `memory_search` searches one Space per call (lane 3 of an internal plan) to sidestep this; that stays correct and is no longer required for attribution.

## Current retrieval

- an internal note
