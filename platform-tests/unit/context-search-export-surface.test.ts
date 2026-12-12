/**
 * The export surface of `runtime/src/search/context-search.ts`
 * (chunk 20 pin, 2026-08-30, before the split).
 *
 * A split's characteristic failure is a GAINED export, and nothing else in the
 * ladder sees one: the seam-parity test checks the names the SEAM re-exports,
 * the graph-budget guard counts modules, and both type-checks are happy to
 * compile a module that now publishes its own internals. Chunk 13 lost a lane's
 * worth of time to exactly that (round LOG, 2026-08-30).
 *
 * So this is the fence. Cutting a 2,750-line file into modules by
 * responsibility must leave the entry point publishing EXACTLY these names --
 * no more, because a provider or a formatter escaping into the public surface
 * is a new API nobody decided to have; and no fewer, because the seam and its
 * six plugin consumers bind them.
 */
import { describe, expect, it } from "vitest";

import * as contextSearch from "../../runtime/src/search/context-search.js";

describe("the context-search entry point", () => {
  it("publishes exactly these runtime names", () => {
    expect(Object.keys(contextSearch).sort()).toEqual([
      // Re-exported from context-search-scope.ts, which was split out first.
      "MAX_SEARCH_SOURCES",
      "buildContextSearchResourceScope",
      "buildProjectContextSearchScope",
      "filterProjectSkillShadows",
      "projectScopeIncludesFlow",
      "resolveContextSearchSources",
      // This module's own.
      "buildFts5Path",
      "buildFts5Snippet",
      "createContextSearchTool",
      "handleSearch",
      "handleSearchWithHits",
      "projectScopeIncludesRuntimeHit",
    ].sort());
  });

  it("keeps the fan-out's internals internal", () => {
    // Named rather than implied, one per responsibility about to become its own
    // module. Each is reachable inside the fan-out and must stay unreachable
    // from outside it: a caller that could run one provider, or format results
    // itself, would be a caller outside the source policy every search goes
    // through.
    const names = Object.keys(contextSearch);
    for (const internal of [
      "searchFts5",
      "searchSkillsProvider",
      "searchToolsProvider",
      "searchFlowsProvider",
      "searchTriggersProvider",
      "searchAgentsProvider",
      "searchForgeTemplatesProvider",
      "searchFoldSource",
      "toolsetResults",
      "formatResults",
      "formatError",
      "formatResultProviderTag",
      "collectHits",
      "deduplicateResults",
      "mergeSameFileResults",
      "aggregateQueryBuckets",
      "interleaveResults",
      "capSessionResultsPerChat",
      "allocateGroupedSessionResults",
      "filterFoldFallbackResults",
      "handleSources",
      "handleSync",
      "handleSetDefaults",
      "handleAddDefaults",
      "handleRemoveDefaults",
      "withTimeout",
      "truncate",
      // Ranked search (2026-09-24): the fan-out, the candidate pipeline and
      // the ranker are reached through the tool, never bound directly.
      "runContextSearchFanOut",
      "handleRankedSearch",
      "classifyContextSearchCall",
      "buildCandidates",
      "mergeDuplicateCandidates",
      "fillCandidateBudget",
      "buildJudgeRequest",
      "buildRankingPrompt",
    ]) {
      expect(names, `${internal} escaped into the public surface`).not.toContain(internal);
    }
  });

  it("is the one module the seam and its consumers bind", () => {
    // Vacuity guard: if the import above resolved to something empty, every
    // assertion here would pass. These four are what the seam re-exports.
    expect(contextSearch.createContextSearchTool).toBeTypeOf("function");
    expect(contextSearch.handleSearch).toBeTypeOf("function");
    expect(contextSearch.handleSearchWithHits).toBeTypeOf("function");
    expect(contextSearch.MAX_SEARCH_SOURCES).toBe(10);
  });
});
