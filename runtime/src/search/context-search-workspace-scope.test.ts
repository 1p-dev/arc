import { beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  querySearchIndex: vi.fn(),
  buildContextSearchResourceScope: vi.fn(),
  agentHasLocalResourcePrincipal: vi.fn(() => true),
}));

vi.mock("./search-indexer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./search-indexer.js")>()),
  querySearchIndex: stubs.querySearchIndex,
}));

vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  agentHasLocalResourcePrincipal: stubs.agentHasLocalResourcePrincipal,
}));

vi.mock("./context-search-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./context-search-scope.js")>()),
  buildContextSearchResourceScope: stubs.buildContextSearchResourceScope,
}));

vi.mock("../context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-sources/service.js")>()),
  listSources: () => [],
  getContextSourceResourceSnapshot: () => ({
    memories: [],
    workspaces: [],
    memoryProvenanceByFoldSlug: new Map(),
    memoryProvenanceBySourceId: new Map(),
    unindexedMemories: [],
  }),
}));

import { searchFts5 } from "./context-search-providers.js";
import { ALL_FTS5_TYPES } from "./context-search-shared.js";
import { planSearch } from "./sources/plan.js";
import { runPlannedSources } from "./sources/run.js";

function wsHit(workspaceId: string, filePath: string, snippet: string): Record<string, unknown> {
  return {
    type: "workspace_file",
    workspace_id: workspaceId,
    workspace_path: filePath,
    title: filePath,
    body: `${filePath}\nWorkspace\nws\n\n${snippet}`,
    _formatted: { body: `${filePath}\nWorkspace\nws\n\n${snippet}` },
  };
}

const JOB_HIT = {
  type: "job",
  source_id: "job-1",
  job_id: "job-1",
  title: "Quarterly review",
  body: "Quarterly review checklist",
  _formatted: { body: "<mark>Quarterly</mark> review checklist" },
};

describe("FTS5 workspace scoping when projectScope is undefined", () => {
  beforeEach(() => {
    stubs.querySearchIndex.mockReset();
    stubs.buildContextSearchResourceScope.mockReset();
    stubs.agentHasLocalResourcePrincipal.mockReset().mockReturnValue(true);
    stubs.querySearchIndex.mockResolvedValue({
      hits: [
        wsHit("ws-own", "notes/own.md", "own workspace secret note"),
        wsHit("ws-global", "docs/shared.md", "global shared handbook"),
        wsHit("ws-project-private", "secrets/plan.md", "project private file"),
        wsHit("ws-other-agent", "private/diary.md", "another agent workspace"),
        JOB_HIT,
      ],
      query: "note",
      processingTimeMs: 1,
    });
  });

  it("pushes allowedWorkspaceIds into querySearchIndex and post-filters private workspaces in searchFts5", async () => {
    const allowed = new Set(["ws-own", "ws-global"]);
    const results = await searchFts5(
      "note",
      ALL_FTS5_TYPES,
      10,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { agentId: "alpha" },
      { requesterAgentId: "alpha", publicChats: false },
      undefined,
      allowed,
    );

    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceIds: ["ws-own", "ws-global"],
      }),
      undefined,
    );
    const paths = results.map((r) => r.path);
    expect(paths).toContain("ws:ws-own notes/own.md");
    expect(paths).toContain("ws:ws-global docs/shared.md");
    expect(paths).not.toContain("ws:ws-project-private secrets/plan.md");
    expect(paths).not.toContain("ws:ws-other-agent private/diary.md");
    expect(results.some((r) => r.type === "job")).toBe(true);
  });

  it("wires unprojected agent resource scope through planSearch so private workspaces stay excluded", async () => {
    stubs.buildContextSearchResourceScope.mockReturnValue({
      memoryRelations: new Map(),
      memoryPolicies: new Map(),
      workspaceRelations: new Map(),
      workspaceConnections: new Map([["ws-global", { entityId: "ws-global", global: true }]]),
      ownedWorkspaceIds: new Set(["ws-own"]),
      memoryInheritedDepths: new Map(),
      workspaceInheritedDepths: new Map(),
    });

    const plan = await planSearch(
      "alpha",
      { keywords: "note" },
      {
        limits: { fts5: 10, skills: 0, tools: 0, flows: 0, triggers: 0, fold: 0, forge_templates: 0, agents: 0 },
        skillsCeiling: 0,
        foldCeilings: { rawFetch: 0, hardCeiling: 0 },
        types: ALL_FTS5_TYPES,
        verbose: false,
        relaxed: false,
      },
      undefined,
      undefined,
      { kind: "agent" },
    );

    expect(plan.kind).toBe("planned");
    if (plan.kind !== "planned") {
      return;
    }
    const run = await runPlannedSources(plan.planned, plan.angles);
    const hits = run.buckets[0]?.results ?? [];
    const paths = hits.map((r) => r.path);
    expect(paths).toContain("ws:ws-own notes/own.md");
    expect(paths).toContain("ws:ws-global docs/shared.md");
    expect(paths).not.toContain("ws:ws-project-private secrets/plan.md");
    expect(paths).not.toContain("ws:ws-other-agent private/diary.md");
    expect(hits.some((r) => r.type === "job")).toBe(true);
  });

  it("excludes every workspace_file hit for an agent without a local resource principal", async () => {
    stubs.agentHasLocalResourcePrincipal.mockReturnValue(false);
    stubs.buildContextSearchResourceScope.mockReturnValue({
      memoryRelations: new Map(),
      memoryPolicies: new Map(),
      workspaceRelations: new Map(),
      workspaceConnections: new Map([["ws-global", { entityId: "ws-global", global: true }]]),
      ownedWorkspaceIds: new Set(["ws-own"]),
      memoryInheritedDepths: new Map(),
      workspaceInheritedDepths: new Map(),
    });

    const plan = await planSearch(
      "remote-peer-agent",
      { keywords: "note" },
      {
        limits: { fts5: 10, skills: 0, tools: 0, flows: 0, triggers: 0, fold: 0, forge_templates: 0, agents: 0 },
        skillsCeiling: 0,
        foldCeilings: { rawFetch: 0, hardCeiling: 0 },
        types: ALL_FTS5_TYPES,
        verbose: false,
        relaxed: false,
      },
      undefined,
      undefined,
      { kind: "agent" },
    );

    expect(plan.kind).toBe("planned");
    if (plan.kind !== "planned") {
      return;
    }
    const run = await runPlannedSources(plan.planned, plan.angles);
    const hits = run.buckets[0]?.results ?? [];
    expect(hits.filter((r) => r.type === "workspace_file")).toEqual([]);
    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceIds: [] }),
      expect.anything(),
    );
  });

  it("keeps operator searches unrestricted across workspaces when unprojected", async () => {
    stubs.buildContextSearchResourceScope.mockReturnValue({
      memoryRelations: new Map(),
      memoryPolicies: new Map(),
      workspaceRelations: new Map(),
      workspaceConnections: new Map(),
      ownedWorkspaceIds: new Set(),
      memoryInheritedDepths: new Map(),
      workspaceInheritedDepths: new Map(),
    });

    const plan = await planSearch(
      "main",
      { keywords: "note" },
      {
        limits: { fts5: 10, skills: 0, tools: 0, flows: 0, triggers: 0, fold: 0, forge_templates: 0, agents: 0 },
        skillsCeiling: 0,
        foldCeilings: { rawFetch: 0, hardCeiling: 0 },
        types: ALL_FTS5_TYPES,
        verbose: false,
        relaxed: false,
      },
      undefined,
      undefined,
      { kind: "operator", kinds: ["memory"] },
    );

    expect(plan.kind).toBe("planned");
    if (plan.kind !== "planned") {
      return;
    }
    const run = await runPlannedSources(plan.planned, plan.angles);
    const hits = run.buckets[0]?.results ?? [];
    expect(hits.map((r) => r.path)).toContain("ws:ws-project-private secrets/plan.md");
    expect(stubs.querySearchIndex.mock.calls[0]?.[0]).not.toHaveProperty("workspaceIds");
  });
});
