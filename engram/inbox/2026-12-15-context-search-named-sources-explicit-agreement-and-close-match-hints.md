# `context_search` `named_sources` agreement with explicit `sources` and bounded close-match hints

**Date:** 2026-12-15
**Task:** T-8193d2703b25

## Summary

Three invariants keep `context_search({ action: "named_sources" })` and `context_search({ sources: [...] })` aligned and stop mistyped UUID refs from presenting as a silent server mismatch.

## Invariants

1. **`namedOnlySourceIds` must be a strict subset of explicit selection (`runtime/src/knowledge/context-source-resolver.ts`).** Building `namedOnlySourceIds` directly from `projectSources`, `memoryBindings` and `workspaceBindings` can advertise deleted, non-`fold`, or resource-shadowed project rows that `resolveEffectiveContextSources` rejects in `selection: { kind: "explicit" }`. Filtering the candidates through explicit selection inside `namedOnlySourceIds` guarantees agreement by construction.
2. **`arc://` UUID space ids compare case-insensitively (`runtime/src/memory-space-registry/resolve-ref.ts`).** `checkRefSpaceId` (`runtime/src/canon/memory-space-ref-space-id.ts`) lowercases UUIDs on both format and parse. `resolveNewRef` must therefore compare UUID `entry.id` values case-insensitively for `arc://` (as `fold-space` and `fold-community` already do) while keeping exact case comparison for non-UUID opaque tokens.
3. **Close-match hints on `unknown_source` never widen scope or auto-search (`runtime/src/search/sources/close-match.ts`, `runtime/src/search/context-search-sources.ts`, `runtime/src/search/sources/policy.ts`).** LLMs frequently mistranscribe 1–2 hex characters when copying 36-character UUID refs from `named_sources`. `named_sources` therefore advertises that `sources` accepts short `slug` values and `repos` accepts `owner/repo`, while `unreachableSourcesNote` appends a bounded `did you mean <ref> (slug: <slug>)?` hint built strictly from sources this chat is already authorised to search (`ownSourceIds`, automatic `allowedSourceIds`, and `namedOnlySourceIds`). Inaccessible look-alikes are excluded from the candidate list, ambiguous ties return `null`, and the rejected input is never auto-searched.
