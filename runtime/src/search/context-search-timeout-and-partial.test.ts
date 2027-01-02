/**
 * Tests for context_search keyword (fts5) and skills deadline alignment,
 * partial-results surfacing, and service 504 timeout handling.
 * Uses stand-in providers and fake timers (no real waiting).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchIndexGateOptions, SearchQueryParams, SearchQueryResult } from "./search-indexer.js";

const stubs = vi.hoisted(() => ({
  querySearchIndex: vi.fn<(params: SearchQueryParams, opts?: SearchIndexGateOptions) => Promise<SearchQueryResult>>(),
  searchSkills: vi.fn<
    () => Promise<
      Array<{
        name: string;
        description: string;
        tags: string[];
        tier: "core" | "deferred";
        path: string;
      }>
    >
  >(),
  searchTools: vi.fn<() => Array<{ name: string; description: string; source: "player-one" | "plugin" }>>(),
}));

vi.mock("./search-indexer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./search-indexer.js")>()),
  querySearchIndex: stubs.querySearchIndex,
}));
vi.mock("../agents/skills/sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/skills/sync.js")>()),
  searchSkills: stubs.searchSkills,
}));
vi.mock("../agents/tools/registry/catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/registry/catalog.js")>()),
  searchTools: stubs.searchTools,
}));
vi.mock("../agents/tools/registry/toolsets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/registry/toolsets.js")>()),
  searchToolsets: () => [],
}));
vi.mock("../flowdown/search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flowdown/search.js")>()),
  searchFlows: () => [],
}));
vi.mock("../flowdown/runtime-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flowdown/runtime-search.js")>()),
  searchFlowRuntime: async () => [],
}));
vi.mock("../agents/forge/template-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/forge/template-search.js")>()),
  searchForgeTemplates: async () => [],
  listForgeTemplatesByCategory: async () => new Map(),
}));
vi.mock("../agents/registry/profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/registry/profiles.js")>()),
  getAllAgentProfiles: () => [],
}));
vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));
vi.mock("../agents/skills/agent-skill-role.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/skills/agent-skill-role.js")>()),
  resolveAgentSkillRole: () => null,
}));
vi.mock("../agents/prompt-config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/prompt-config/config.js")>()),
  resolveEffectiveHintedSkills: async () => new Set<string>(),
}));
vi.mock("../agents/skills/prefix-held.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/skills/prefix-held.js")>()),
  resolveSkillsLeftOutOfSearch: async () => new Set<string>(),
}));
vi.mock("../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projects/store.js")>()),
  getSessionProjectId: () => undefined,
}));
vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceGetDefault: async () => null,
  workspaceGet: async () => null,
  getAgentWorkspaceIdSync: () => null,
}));
vi.mock("../memory-space-registry/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory-space-registry/registry.js")>()),
  listConnectedMemorySpaces: () => [],
  listMemorySpaces: () => [],
}));
vi.mock("../memory-providers/accounts/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory-providers/accounts/store.js")>()),
  memoryAccountPlaces: () => new Map(),
  readStoredMemoryAccount: () => null,
}));
vi.mock("../context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-sources/service.js")>()),
  listSources: () => [],
  getSource: () => undefined,
  getContextSourceResourceSnapshot: () => ({
    memories: [],
    workspaces: [],
    memoryProvenanceByFoldSlug: new Map(),
  }),
}));
vi.mock("./context-search-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./context-search-scope.js")>()),
  buildContextSearchResourceScope: () => ({}),
  resolveContextSearchSources: () => ({
    allowedSourceIds: [],
    namedOnlySourceIds: [],
    rejected: [],
  }),
}));

import type { HelperChoice } from "../agents/routing/helper-model.js";
import { handleHydratedSearch, type HydratedSearchDeps } from "./context-search-hydrated.js";
import { handleRankedSearch, type RankedSearchDeps } from "./context-search-ranked.js";
import { DEFAULT_FTS5_TIMEOUT_MS, DEFAULT_SKILLS_TIMEOUT_MS, DEFAULT_TIMEOUT_MS } from "./context-search-shared.js";
import { handleSearchWithHits } from "./context-search.js";
import { readHydrateOptions } from "./hydrate/options.js";
import { EMPTY_ALREADY_HAVE } from "./hydrate/plan.js";
import { instanceIndexKind } from "./sources/kinds/instance-index.js";
import { skillsKind } from "./sources/kinds/skills.js";
import { toolsKind } from "./sources/kinds/tools.js";
import { runPlannedSources } from "./sources/run.js";
import type { SearchCaller } from "./sources/types.js";

const RANKER_CHOICE: HelperChoice = {
  kind: "judgement",
  step: "judgement",
  provider: "test",
  model: "jev-test",
};

function rankedDeps(): RankedSearchDeps {
  return {
    chooseRanker: () => RANKER_CHOICE,
    runRanker: async (_choice, _brief, keyed) => ({
      ok: true,
      model: "jev-test",
      latencyMs: 5,
      scores: new Map(keyed.map(({ key }) => [key, 0.85])),
    }),
    attachedToolNames: async () => new Set(),
    workspaces: async () => new Map(),
    memorySpaceRoots: () => [],
    explanations: () => new Set(),
    log: () => {},
  };
}

function hydratedDeps(): HydratedSearchDeps {
  const base = rankedDeps();
  return {
    ...base,
    judgeGroup: async (_group, brief, keyed) => base.runRanker(RANKER_CHOICE, brief, keyed),
    alreadyHave: async () => EMPTY_ALREADY_HAVE,
    recordHydrated: async () => {},
    loadSkill: async () => null,
    readSpan: async () => null,
    attachTools: async () => ({ attached: [], refused: [] }),
    attachableTools: async () => null,
  };
}

function makeCaller(timeout?: number): SearchCaller {
  return {
    agentId: "main",
    profile: {
      limits: {
        fts5: 5,
        skills: 3,
        tools: 2,
        flows: 0,
        triggers: 0,
        fold: 0,
        forge_templates: 0,
        agents: 0,
      },
      skillsCeiling: 5,
      foldCeilings: { rawFetch: 10, hardCeiling: 10 },
      types: ["job", "task"],
      verbose: false,
      relaxed: false,
      ...(timeout !== undefined ? { timeout } : {}),
    },
    publicChats: false,
    admitWithinMs: 12_000,
    foldSources: [],
    ownSourceIds: new Set(),
    pickedSourceIds: new Set(),
    sourceRefs: new Map(),
    resourceSnapshot: { memories: [], workspaces: [], memoryProvenanceByFoldSlug: new Map() },
  };
}

function jobHit(id: string, title: string): Record<string, unknown> {
  return {
    id,
    type: "job",
    job_id: id,
    title,
    body: `Details for ${title}`,
    _formatted: { title, body: `<mark>${title}</mark> details` },
  };
}

beforeEach(() => {
  stubs.querySearchIndex.mockReset().mockResolvedValue({ hits: [], query: "", processingTimeMs: 1 });
  stubs.searchSkills.mockReset().mockResolvedValue([]);
  stubs.searchTools.mockReset().mockReturnValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("context_search keyword and skills deadlines", () => {
  it("gives fts5 8500ms, skills 5000ms, and keeps other catalogues at 2000ms while honoring explicit timeout", async () => {
    expect(DEFAULT_FTS5_TIMEOUT_MS).toBe(8500);
    expect(DEFAULT_SKILLS_TIMEOUT_MS).toBe(5000);
    expect(DEFAULT_TIMEOUT_MS).toBe(2000);

    const caller = makeCaller();
    const [fts] = await instanceIndexKind.sources(caller);
    const [skills] = await skillsKind.sources(caller);
    const [tools] = await toolsKind.sources(caller);
    expect(fts.deadlineMs).toBe(8500);
    expect(skills.deadlineMs).toBe(5000);
    expect(tools.deadlineMs).toBe(2000);

    const overrideCaller = makeCaller(1500);
    const [ftsOverride] = await instanceIndexKind.sources(overrideCaller);
    const [skillsOverride] = await skillsKind.sources(overrideCaller);
    expect(ftsOverride.deadlineMs).toBe(1500);
    expect(skillsOverride.deadlineMs).toBe(1500);
  });

  it("lets skills finish at 3.5s while a 2.5s tool search still times out at 2s (fake timers)", async () => {
    vi.useFakeTimers();
    stubs.searchSkills.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve([
                {
                  name: "deploy-check",
                  description: "Checks deploy",
                  tags: [],
                  tier: "deferred",
                  path: "/s",
                },
              ]),
            3500,
          ),
        ),
    );
    const caller = makeCaller();
    const [skills] = await skillsKind.sources(caller);
    const [tools] = await toolsKind.sources(caller);
    const slowTools = {
      ...tools,
      search: () => new Promise<never>(() => {}),
    };

    const runPromise = runPlannedSources(
      [
        { source: skills, limit: 3 },
        { source: slowTools, limit: 2 },
      ],
      [{ keywords: "deploy" }],
    );

    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(1500);
    const run = await runPromise;

    expect(run.strandRan.has("skills")).toBe(true);
    expect(run.buckets[0].results.map((hit) => hit.provider)).toEqual(["skills"]);
    expect(run.timedOutSources).toEqual([{ sourceId: "tools", shownAs: "tools", reason: "timeout", deadlineMs: 2000 }]);
  });

  it("requests acceptPartial on fts5 and shows one plain top notice across raw, ranked, and hydrated modes even when both angles are partial", async () => {
    stubs.querySearchIndex.mockImplementation(async (params) => ({
      hits: [jobHit(`job-${params.q}`, `Release ${params.q}`)],
      query: params.q,
      processingTimeMs: 42,
      partial: true,
    }));

    const expectedNotice =
      "Partial (fts5): only all-words matches returned because the wider search timed out; try fewer or rarer words if needed.";

    const raw = await handleSearchWithHits("main", {
      query: "release",
      query2: "deploy",
      keywords: "release",
      raw: true,
    });
    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({ q: "release" }),
      expect.objectContaining({ timeoutMs: 8500, acceptPartial: true }),
    );
    expect(raw.text).toContain(expectedNotice);
    expect(raw.text.split(expectedNotice)).toHaveLength(2);
    expect(raw.text.indexOf(expectedNotice)).toBeLessThan(raw.text.indexOf("Release release"));

    const ranked = await handleRankedSearch(
      { agentId: "main" },
      { query: "release", query2: "deploy", keywords: "release", brief: "Find release jobs" },
      "Find release jobs",
      rankedDeps(),
    );
    expect(ranked).toContain(expectedNotice);
    expect(ranked.split(expectedNotice)).toHaveLength(2);
    expect(ranked.indexOf(expectedNotice)).toBeLessThan(ranked.indexOf("job:job-release"));

    const hydrated = await handleHydratedSearch(
      { agentId: "main" },
      { query: "release", query2: "deploy", keywords: "release", brief: "Find release jobs" },
      "Find release jobs",
      readHydrateOptions({ attach: ["memory"] }),
      hydratedDeps(),
    );
    const hydratedText = hydrated.content[0].text;
    expect(hydratedText).toContain(expectedNotice);
    expect(hydratedText.split(expectedNotice)).toHaveLength(2);
    expect(hydratedText.indexOf(expectedNotice)).toBeLessThan(hydratedText.indexOf("Searched:"));

    // Even when partial pass-1 hits are all dropped downstream, the notice still stands at the top.
    stubs.querySearchIndex.mockResolvedValueOnce({
      hits: [],
      query: "release",
      processingTimeMs: 42,
      partial: true,
    });
    const emptyPartial = await handleRankedSearch(
      { agentId: "main" },
      { keywords: "release", brief: "Find release jobs" },
      "Find release jobs",
      rankedDeps(),
    );
    expect(emptyPartial).toContain(expectedNotice);
  });

  it("surfaces a top timeout notice on an older indexer's 504 search_timeout, including when one of two angles answered", async () => {
    const http504 = new Error('search_indexer_http_504:{"ok":false,"error":"search_timeout"}');

    stubs.querySearchIndex.mockRejectedValueOnce(http504);
    const singleRaw = await handleSearchWithHits("main", { keywords: "release", raw: true });
    expect(singleRaw.text).toContain("Timed out (not searched): fts5 (8500ms) -- search again.");
    expect(singleRaw.text).toContain("[fts5] timed out (8500ms)");

    stubs.querySearchIndex
      .mockResolvedValueOnce({
        hits: [jobHit("job-1", "Release job")],
        query: "release",
        processingTimeMs: 12,
      })
      .mockRejectedValueOnce(http504);
    const twoAngleRanked = await handleRankedSearch(
      { agentId: "main" },
      { query: "release", query2: "deploy", keywords: "release", brief: "Find release jobs" },
      "Find release jobs",
      rankedDeps(),
    );
    const partialAngleNotice = "Partial (fts5): one query angle did not finish (8500ms) -- search again if needed.";
    expect(twoAngleRanked).toContain(partialAngleNotice);
    expect(twoAngleRanked.indexOf(partialAngleNotice)).toBeLessThan(twoAngleRanked.indexOf("job:job-1"));
  });
});
