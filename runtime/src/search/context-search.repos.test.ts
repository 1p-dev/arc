/**
 * End-to-end tests for `context_search({ repos: [...] })` (T-1211):
 * - Additive with automatic sources, union with `sources`, trim priority
 *   (own -> named repos -> automatic), and >10 refusal.
 * - Reach never widens: an out-of-project repo space stays invisible (never
 *   searched and never reported as ambiguous).
 * - Per-repo status lines (searched, no memory space, ambiguous, timed out)
 *   and non-repo timeout lines appear near the top of raw, ranked, and
 *   hydrated answers, never buried in the footer.
 * - Harness session door inherits `repos` through `sessionSearchShape()` and
 *   `runHarnessSearch({ kind: "session" })`; operator door leaves it out.
 * - Guard: two named repos that both have hits both appear in one answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  getClientForSource: vi.fn(),
  extraAutoSources: [] as Array<{
    id: string;
    slug: string;
    availability?: "ok" | "missing" | "unreachable";
    availabilityCheckedAt?: string;
  }>,
  reachableIds: new Set<string>(),
  namedOnlyIds: new Set<string>(),
  spaces: [] as Array<Record<string, unknown>>,
}));

vi.mock("./search-indexer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./search-indexer.js")>()),
  querySearchIndex: async (params: { q: string }) => ({ hits: [], query: params.q, processingTimeMs: 1 }),
}));
vi.mock("../agents/skills/sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/skills/sync.js")>()),
  searchSkills: async () => [],
}));
vi.mock("../agents/tools/registry/catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/registry/catalog.js")>()),
  searchTools: () => [],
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
vi.mock("../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projects/store.js")>()),
  getSessionProjectId: () => undefined,
}));
vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceGetDefault: async () => ({ id: "ws-global", localPath: "/ws/global" }),
  workspaceGet: async () => null,
  getAgentWorkspaceIdSync: () => "ws-agent",
}));
vi.mock("../memory-providers/accounts/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory-providers/accounts/store.js")>()),
  memoryAccountPlaces: () => new Map([["fold-community:repos", "automatic"]]),
  readStoredMemoryAccount: (id: string) =>
    id === "fold-community:repos"
      ? { id, provider: "fold-community", url: "https://fold.example.com", name: "repos" }
      : null,
}));

function foldSource(id: string, slug: string) {
  return {
    id,
    type: "fold" as const,
    name: slug,
    description: null,
    config: { slug, projectId: `project-${slug}` },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

const OWN_ID = "fold:own-notes";
const AUTO_ID = "fold:project-auto";
const ARC_ID = "manual-fold:repo-arc";
const ARC_DEV_ID = "manual-fold:repo-arc-dev";
const FOLD_ID = "manual-fold:repo-fold";
const SECRET_ID = "manual-fold:repo-secret";

const BASE_SOURCES = [
  foldSource(OWN_ID, "own-notes"),
  foldSource(AUTO_ID, "project-auto"),
  foldSource(ARC_ID, "repo-arc"),
  foldSource(ARC_DEV_ID, "repo-arc-dev"),
  foldSource(FOLD_ID, "repo-fold"),
  foldSource(SECRET_ID, "repo-secret"),
];

function allSources() {
  return [
    ...BASE_SOURCES,
    ...stubs.extraAutoSources.map(({ id, slug, ...availability }) => ({ ...foldSource(id, slug), ...availability })),
  ];
}

function repoSpace(
  id: string,
  spaceId: string,
  indexSource: string,
  owner: string,
  repo: string,
  branch: string | null,
) {
  return {
    kind: "repository" as const,
    id,
    provider: "fold-community" as const,
    spaceId,
    title: `${owner}/${repo}`,
    account: "fold-community:repos",
    indexSource,
    repository: { owner, repo, branch },
  };
}

const ARC_SPACE = repoSpace("reg-arc", "repo-arc", ARC_ID, "1p-dev", "arc", "main");
const ARC_DEV_SPACE = repoSpace("reg-arc-dev", "repo-arc-dev", ARC_DEV_ID, "1p-dev", "arc", "dev");
const FOLD_SPACE = repoSpace("reg-fold", "repo-fold", FOLD_ID, "1p-dev", "fold", "main");
// Outside the caller's project -- must stay invisible.
const SECRET_SPACE = repoSpace("reg-secret", "repo-secret", SECRET_ID, "other-org", "arc", "main");

vi.mock("../memory-space-registry/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory-space-registry/registry.js")>()),
  listConnectedMemorySpaces: () => stubs.spaces,
  listMemorySpaces: () => stubs.spaces,
}));

vi.mock("../context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-sources/service.js")>()),
  listSources: () => allSources(),
  getSource: (id: string) => allSources().find((source) => source.id === id),
  getContextSourceResourceSnapshot: () => ({
    memories: [{ sourceId: OWN_ID, primaryOwner: true, legacyOwnerOverlay: false, searchAccess: true }],
    workspaces: [],
    memoryProvenanceByFoldSlug: new Map(),
  }),
  getClientForSource: stubs.getClientForSource,
}));

vi.mock("./context-search-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./context-search-scope.js")>()),
  buildContextSearchResourceScope: () => ({}),
  resolveContextSearchSources: (
    _agentId: string,
    sources: ReadonlyArray<{ id: string }>,
    _projectScope: unknown,
    selection: { kind: string; sourceIds?: string[] },
  ) => {
    const known = (id: string) => sources.some((source) => source.id === id);
    if (selection.kind === "explicit") {
      const asked = selection.sourceIds ?? [];
      return {
        allowedSourceIds: asked.filter((id) => known(id) && stubs.reachableIds.has(id)),
        rejected: asked
          .filter((id) => !known(id) || !stubs.reachableIds.has(id))
          .map((sourceId) => ({
            sourceId,
            reason: known(sourceId) ? ("memory_not_in_project" as const) : ("unknown_source" as const),
            projectRelations: [],
          })),
      };
    }
    const automatic = sources
      .map((source) => source.id)
      .filter((id) => stubs.reachableIds.has(id) && !stubs.namedOnlyIds.has(id));
    const namedOnly = sources
      .map((source) => source.id)
      .filter((id) => stubs.reachableIds.has(id) && stubs.namedOnlyIds.has(id));
    return {
      allowedSourceIds: automatic,
      namedOnlySourceIds: namedOnly,
      rejected: [],
    };
  },
}));

import type { HelperChoice } from "../agents/routing/helper-model.js";
import { memorySearchShape, sessionSearchShape } from "../mcp-server/tools/search-shape.js";
import { handleHydratedSearch, type HydratedSearchDeps } from "./context-search-hydrated.js";
import { classifyContextSearchCall, handleRankedSearch, type RankedSearchDeps } from "./context-search-ranked.js";
import { createContextSearchTool, MAX_SEARCH_SOURCES } from "./context-search.js";
import { runHarnessSearch } from "./harness-search.js";
import { readHydrateOptions } from "./hydrate/options.js";
import { EMPTY_ALREADY_HAVE } from "./hydrate/plan.js";

function foldHit(id: string, score: number, file: string) {
  return {
    id,
    title: id,
    content: `Details about ${id}.`,
    snippet: "",
    score,
    strength: 1,
    combined_score: score,
    metadata: { file_path: file },
    line_start: 1,
    line_end: 15,
    created_at: "2026-12-10T08:00:00.000Z",
  };
}

const tool = createContextSearchTool("main", "/ws/agent", "agent:main:aa:repos-test");
const RANKER_CHOICE: HelperChoice = { kind: "judgement", step: "judgement", provider: "test", model: "jev-test" };

function rankedDeps(scoresByPath: Record<string, number>): RankedSearchDeps {
  return {
    chooseRanker: () => RANKER_CHOICE,
    runRanker: async (_choice, _brief, keyed) => ({
      ok: true,
      model: "jev-test",
      latencyMs: 5,
      scores: new Map(
        keyed.map(({ key, candidate }) => {
          const match = Object.entries(scoresByPath).find(([part]) => candidate.id.includes(part));
          return [key, match ? match[1] : 0.75];
        }),
      ),
    }),
    attachedToolNames: async () => new Set(),
    workspaces: async () => new Map(),
    memorySpaceRoots: () => [],
    explanations: () => new Set(),
    log: () => {},
  };
}

function hydratedDeps(scoresByPath: Record<string, number>): HydratedSearchDeps {
  const base = rankedDeps(scoresByPath);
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

beforeEach(() => {
  vi.spyOn(performance, "now").mockReturnValue(1000);
  stubs.extraAutoSources = [];
  stubs.spaces = [ARC_SPACE, FOLD_SPACE, SECRET_SPACE];
  stubs.reachableIds = new Set([OWN_ID, AUTO_ID, ARC_ID, FOLD_ID]);
  stubs.namedOnlyIds = new Set([ARC_ID, FOLD_ID]);
  stubs.getClientForSource.mockReset().mockImplementation(async () => ({
    search: async (project: string) => {
      if (project === "project-own-notes") {
        return { results: [foldHit("own-rule", 0.88, "notes/own.md")] };
      }
      if (project === "project-project-auto") {
        return { results: [foldHit("auto-rule", 0.84, "notes/auto.md")] };
      }
      if (project === "project-repo-arc") {
        return { results: [foldHit("arc-search", 0.91, "engram/arc-rule.md")] };
      }
      if (project === "project-repo-fold") {
        return { results: [foldHit("fold-index", 0.89, "engram/fold-rule.md")] };
      }
      return { results: [] };
    },
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("context_search repos parameter", () => {
  it("is accepted by ranked calls and inherited by the harness session door (not operator memory_search)", async () => {
    expect(classifyContextSearchCall({ brief: "Find rules", query: "rules", repos: ["arc"] })).toEqual({
      mode: "ranked",
      brief: "Find rules",
    });
    expect(Object.keys(sessionSearchShape())).toContain("repos");
    expect(Object.keys(memorySearchShape())).not.toContain("repos");

    const sessionRes = await runHarnessSearch(
      { kind: "session", agentId: "main", sessionKey: "agent:main:aa:harness" },
      { query: "rules", repos: ["1p-dev/arc"], raw: true },
    );
    expect(sessionRes.text).toContain("Repos:");
    expect(sessionRes.text).toContain("- 1p-dev/arc (1p-dev/arc@main): searched (1 hit)");
    expect(sessionRes.text).toContain("engram/arc-rule.md");
  });

  it("adds named repos to automatic sources rather than replacing them, and keeps out-of-project spaces invisible", async () => {
    // SECRET_SPACE also has repo name "arc" (other-org/arc) but is NOT in reachableIds.
    // Searching bare "arc" must match ARC_SPACE cleanly (not ambiguous!) and never reach SECRET_SPACE.
    const searchedProjects: string[] = [];
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (project: string) => {
        searchedProjects.push(project);
        if (project === "project-own-notes") {
          return { results: [foldHit("own-rule", 0.88, "notes/own.md")] };
        }
        if (project === "project-project-auto") {
          return { results: [foldHit("auto-rule", 0.84, "notes/auto.md")] };
        }
        if (project === "project-repo-arc") {
          return { results: [foldHit("arc-search", 0.91, "engram/arc-rule.md")] };
        }
        return { results: [] };
      },
    }));

    const out = (await tool.execute("call-1", {
      query: "rules",
      repos: ["arc", "other-org/arc"],
      raw: true,
    })) as unknown as string;

    expect(searchedProjects).toContain("project-own-notes");
    expect(searchedProjects).toContain("project-project-auto");
    expect(searchedProjects).toContain("project-repo-arc");
    expect(searchedProjects).not.toContain("project-repo-secret");
    expect(out).toContain(
      "Repos:\n- arc (1p-dev/arc@main): searched (1 hit)\n- other-org/arc: no memory space for this repository",
    );
    expect(out.indexOf("Repos:")).toBeLessThan(out.indexOf("engram/arc-rule.md"));
  });

  it("unions repos with sources when both are passed, and refuses more than 10 repos", async () => {
    const searchedProjects: string[] = [];
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (project: string) => {
        searchedProjects.push(project);
        return { results: [foldHit(project, 0.85, `${project}.md`)] };
      },
    }));

    const unionOut = (await tool.execute("call-1", {
      query: "rules",
      sources: [AUTO_ID],
      repos: ["1p-dev/arc"],
      raw: true,
    })) as unknown as string;
    expect(searchedProjects).toContain("project-project-auto");
    expect(searchedProjects).toContain("project-repo-arc");
    expect(unionOut).toContain("- 1p-dev/arc (1p-dev/arc@main): searched (1 hit)");

    const tooMany = Array.from({ length: MAX_SEARCH_SOURCES + 1 }, (_, i) => `repo-${i}`);
    const refused = (await tool.execute("call-2", {
      query: "rules",
      repos: tooMany,
      raw: true,
    })) as unknown as string;
    expect(refused).toContain(`too many repos: ${MAX_SEARCH_SOURCES + 1} named, max ${MAX_SEARCH_SOURCES}`);
  });

  it("refuses when the deduplicated union of sources and matched repos exceeds 10, without searching", async () => {
    stubs.extraAutoSources = Array.from({ length: 8 }, (_, i) => ({
      id: `fold:union-extra-${i}`,
      slug: `union-extra-${i}`,
    }));
    for (const extra of stubs.extraAutoSources) {
      stubs.reachableIds.add(extra.id);
    }

    const searchedProjects: string[] = [];
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (project: string) => {
        searchedProjects.push(project);
        return { results: [] };
      },
    }));

    // 9 distinct sources (<= 10) + 2 distinct matched repos (<= 10) = 11 unique (> 10).
    const nineSources = [AUTO_ID, ...stubs.extraAutoSources.map((s) => s.id)];
    const refused = (await tool.execute("call-union-refuse", {
      query: "rules",
      sources: nineSources,
      repos: ["1p-dev/arc", "1p-dev/fold"],
      raw: true,
    })) as unknown as string;

    expect(refused).toContain(
      `too many sources: ${MAX_SEARCH_SOURCES + 1} named across sources and repos, max ${MAX_SEARCH_SOURCES}`,
    );
    expect(searchedProjects).toEqual([]);

    // Overlapping sources + repos that deduplicate to 10 are allowed.
    const overlappingNineSources = [ARC_ID, ...stubs.extraAutoSources.map((s) => s.id)];
    const allowed = (await tool.execute("call-union-allow", {
      query: "rules",
      sources: overlappingNineSources,
      repos: ["1p-dev/arc", "1p-dev/fold"],
      raw: true,
    })) as unknown as string;

    expect(allowed).not.toContain("too many sources:");
    expect(searchedProjects).toContain("project-repo-arc");
    expect(searchedProjects).toContain("project-repo-fold");
  });

  it("shows a matched repo whose source fails without a timeout as not searched, never searched", async () => {
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (project: string) => {
        if (project === "project-repo-fold") {
          throw new Error("502 bad gateway");
        }
        if (project === "project-repo-arc") {
          return { results: [foldHit("arc-search", 0.91, "engram/arc-rule.md")] };
        }
        return { results: [foldHit("own-rule", 0.88, "notes/own.md")] };
      },
    }));

    const raw = (await tool.execute("call-fail-raw", {
      query: "rules",
      repos: ["1p-dev/arc", "1p-dev/fold"],
      raw: true,
    })) as unknown as string;

    expect(raw).toContain("- 1p-dev/arc (1p-dev/arc@main): searched (1 hit)");
    expect(raw).toContain("- 1p-dev/fold (1p-dev/fold@main): not searched (error: 502 bad gateway)");
    expect(raw).not.toMatch(/- 1p-dev\/fold \([^)]*\): searched/);
    expect(raw).not.toContain("1p-dev/fold (1p-dev/fold@main): timed out");

    const ranked = await handleRankedSearch(
      { agentId: "main", workspaceDir: "/ws/agent" },
      { query: "rules", brief: "Check repo rules", repos: ["1p-dev/arc", "1p-dev/fold"] },
      "Check repo rules",
      rankedDeps({ "arc-rule.md": 0.92, "own.md": 0.85 }),
    );
    expect(ranked).toContain("- 1p-dev/arc (1p-dev/arc@main): searched (1 hit)");
    expect(ranked).toContain("- 1p-dev/fold (1p-dev/fold@main): not searched (error: 502 bad gateway)");
    expect(ranked).not.toMatch(/- 1p-dev\/fold \([^)]*\): searched/);
  });

  it("prints a single plain 'not searched' line for a matched repo on a keywords-only call", async () => {
    const out = (await tool.execute("call-kw-only", {
      keywords: "rules",
      repos: ["1p-dev/arc"],
      raw: true,
    })) as unknown as string;

    expect(out).toContain("Repos:\n- 1p-dev/arc (1p-dev/arc@main): not searched\n");
    expect(out).not.toContain("not searched (not searched)");
  });

  it("trims automatic sources before named repos when total exceeds 10", async () => {
    stubs.extraAutoSources = Array.from({ length: 10 }, (_, i) => ({
      id: `fold:auto-extra-${i}`,
      slug: `auto-extra-${i}`,
    }));
    for (const extra of stubs.extraAutoSources) {
      stubs.reachableIds.add(extra.id);
    }

    const searchedProjects: string[] = [];
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (project: string) => {
        searchedProjects.push(project);
        return { results: [] };
      },
    }));

    const out = (await tool.execute("call-1", {
      query: "rules",
      repos: ["1p-dev/arc", "1p-dev/fold"],
      raw: true,
    })) as unknown as string;

    expect(searchedProjects).toContain("project-own-notes");
    expect(searchedProjects).toContain("project-repo-arc");
    expect(searchedProjects).toContain("project-repo-fold");
    // 10 non-own ceiling + 1 own headroom = 11 searched; 2 named repos + 8 of 11 automatic fit, 3 automatic trimmed.
    expect(out).toContain("SOURCES TRIMMED");
    expect(out).toContain("fold:auto-extra-9");
    expect(out).not.toMatch(/SOURCES TRIMMED:[^\n]*(repo-arc|repo-fold)/);
  });

  it.each([
    { availability: "missing", searchesTheLast: true },
    { availability: "unreachable", searchesTheLast: false },
  ] as const)(
    "with a $availability source among the first ten, searches the last one: $searchesTheLast",
    async ({ availability, searchesTheLast }) => {
      // The caller's own space, the project's one and ten more: one past the limit.
      stubs.extraAutoSources = Array.from({ length: 10 }, (_, i) => ({
        id: `fold:auto-extra-${i}`,
        slug: `auto-extra-${i}`,
        ...(i === 0 ? { availability, availabilityCheckedAt: new Date().toISOString() } : {}),
      }));
      for (const extra of stubs.extraAutoSources) {
        stubs.reachableIds.add(extra.id);
      }
      const searchedProjects: string[] = [];
      stubs.getClientForSource.mockImplementation(async () => ({
        search: async (project: string) => {
          searchedProjects.push(project);
          return { results: [] };
        },
      }));

      const out = (await tool.execute("call-1", { query: "rules", raw: true })) as unknown as string;

      expect(searchedProjects.includes("project-auto-extra-9")).toBe(searchesTheLast);
      expect(out.includes("SOURCES TRIMMED")).toBe(!searchesTheLast);
      // Neither is asked, and both are still named with the reason.
      expect(searchedProjects).not.toContain("project-auto-extra-0");
      expect(out).toMatch(/auto-extra-0\] not searched: its Fold (project no longer exists|endpoint could not be)/);
    },
  );

  it("counts a missing source the call names, as any other", async () => {
    stubs.extraAutoSources = Array.from({ length: MAX_SEARCH_SOURCES + 1 }, (_, i) => ({
      id: `fold:auto-extra-${i}`,
      slug: `auto-extra-${i}`,
      ...(i === 0 ? { availability: "missing" as const } : {}),
    }));
    for (const extra of stubs.extraAutoSources) {
      stubs.reachableIds.add(extra.id);
    }

    const out = (await tool.execute("call-1", {
      query: "rules",
      sources: stubs.extraAutoSources.map((extra) => extra.id),
      raw: true,
    })) as unknown as string;

    expect(out).toContain(`too many sources: ${MAX_SEARCH_SOURCES + 1} pinned`);
  });

  it("reports ambiguous two-branch repos near the top and searches neither branch", async () => {
    stubs.spaces = [ARC_SPACE, ARC_DEV_SPACE, FOLD_SPACE];
    stubs.reachableIds.add(ARC_DEV_ID);
    stubs.namedOnlyIds.add(ARC_DEV_ID);

    const searchedProjects: string[] = [];
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (project: string) => {
        searchedProjects.push(project);
        return { results: [] };
      },
    }));

    const out = (await tool.execute("call-1", {
      query: "rules",
      repos: ["1p-dev/arc"],
      raw: true,
    })) as unknown as string;

    expect(searchedProjects).not.toContain("project-repo-arc");
    expect(searchedProjects).not.toContain("project-repo-arc-dev");
    expect(out).toContain("- 1p-dev/arc: ambiguous -- candidates:");
    expect(out).toContain("1p-dev/arc@main");
    expect(out).toContain("1p-dev/arc@dev");
  });

  it("shows timed-out repos and timed-out non-repo sources near the top (outside the footer) across raw, ranked, and hydrated modes", async () => {
    const gateTimeout = Object.assign(new Error("timed out"), { name: "GateTimeoutError" });
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (project: string) => {
        if (project === "project-repo-fold" || project === "project-project-auto") {
          throw gateTimeout;
        }
        if (project === "project-repo-arc") {
          return { results: [foldHit("arc-search", 0.91, "engram/arc-rule.md")] };
        }
        return { results: [foldHit("own-rule", 0.88, "notes/own.md")] };
      },
    }));

    // Ranked (pointer-only)
    const ranked = await handleRankedSearch(
      { agentId: "main", workspaceDir: "/ws/agent" },
      { query: "rules", brief: "Check repo rules", repos: ["1p-dev/arc", "1p-dev/fold", "no-such-repo"] },
      "Check repo rules",
      rankedDeps({ "arc-rule.md": 0.92, "own.md": 0.85 }),
    );
    expect(ranked).toContain(
      '- 1p-dev/fold (1p-dev/fold@main): timed out (3500ms), not searched -- search again with repos: ["1p-dev/fold"]',
    );
    expect(ranked).toContain("- no-such-repo: no memory space for this repository");
    expect(ranked).toContain("Timed out (not searched): fold:project-auto (3500ms) -- search again.");
    // Must appear near the top, BEFORE the result rows and well before the Searched footer.
    expect(ranked.indexOf("Repos:")).toBeLessThan(ranked.indexOf("engram/arc-rule.md"));
    expect(ranked.indexOf("Timed out (not searched): fold:project-auto")).toBeLessThan(
      ranked.indexOf("engram/arc-rule.md"),
    );

    // Hydrated
    const hydrated = await handleHydratedSearch(
      { agentId: "main", workspaceDir: "/ws/agent" },
      { query: "rules", brief: "Check repo rules", repos: ["1p-dev/arc", "1p-dev/fold"] },
      "Check repo rules",
      readHydrateOptions({ attach: ["memory"] }),
      hydratedDeps({ "arc-rule.md": 0.92, "own.md": 0.85 }),
    );
    const hydratedText = hydrated.content[0].text;
    expect(hydratedText).toContain("Repos:");
    expect(hydratedText).toContain(
      '- 1p-dev/fold (1p-dev/fold@main): timed out (3500ms), not searched -- search again with repos: ["1p-dev/fold"]',
    );
    expect(hydratedText).toContain("Timed out (not searched): fold:project-auto (3500ms) -- search again.");
    expect(hydratedText.indexOf("Repos:")).toBeLessThan(hydratedText.indexOf("Searched:"));
  });

  it("guard: two named repos that both have hits both appear in one answer (ranked and raw)", async () => {
    const ranked = await handleRankedSearch(
      { agentId: "main", workspaceDir: "/ws/agent" },
      { query: "rules", brief: "Check arc and fold rules", repos: ["1p-dev/arc", "1p-dev/fold"] },
      "Check arc and fold rules",
      rankedDeps({ "arc-rule.md": 0.92, "fold-rule.md": 0.9, "own.md": 0.8 }),
    );
    expect(ranked).toContain("engram/arc-rule.md");
    expect(ranked).toContain("engram/fold-rule.md");
    expect(ranked).toContain("- 1p-dev/arc (1p-dev/arc@main): searched (1 hit)");
    expect(ranked).toContain("- 1p-dev/fold (1p-dev/fold@main): searched (1 hit)");

    const raw = (await tool.execute("call-1", {
      query: "rules",
      repos: ["1p-dev/arc", "1p-dev/fold"],
      raw: true,
    })) as unknown as string;
    expect(raw).toContain("engram/arc-rule.md");
    expect(raw).toContain("engram/fold-rule.md");
    expect(raw).toContain("- 1p-dev/arc (1p-dev/arc@main): searched (1 hit)");
    expect(raw).toContain("- 1p-dev/fold (1p-dev/fold@main): searched (1 hit)");
  });
});
