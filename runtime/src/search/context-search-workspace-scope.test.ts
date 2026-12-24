import { beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  querySearchIndex: vi.fn(),
  buildContextSearchResourceScope: vi.fn(),
  resolveAgentLocalResourcePrincipal: vi.fn(() => "local" as "local" | "sandboxed" | "none"),
  isAgentJailed: vi.fn(() => false),
  readAgentJailStatus: vi.fn(() => "not_jailed" as "jailed" | "not_jailed" | "unknown"),
  resolveAgentProfileId: vi.fn(() => "worker"),
  listSharesForAgent: vi.fn(
    () => [] as Array<{ agentId: string; workspaceId: string; sharedAt: string; sharedBy: string }>,
  ),
  isOutsideTurnForGate: vi.fn(() => false),
}));

vi.mock("./search-indexer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./search-indexer.js")>()),
  querySearchIndex: stubs.querySearchIndex,
}));

vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: stubs.resolveAgentLocalResourcePrincipal,
  isAgentJailed: stubs.isAgentJailed,
  readAgentJailStatus: stubs.readAgentJailStatus,
}));

vi.mock("../agents/agent-profiles/resolve.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-profiles/resolve.js")>()),
  resolveAgentProfileId: stubs.resolveAgentProfileId,
}));

vi.mock("../workspaces/sandbox.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/sandbox.js")>()),
  listSharesForAgent: stubs.listSharesForAgent,
}));

vi.mock("../agents/tools/policy/outside-turn-gate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/policy/outside-turn-gate.js")>()),
  isOutsideTurnForGate: stubs.isOutsideTurnForGate,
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
import type { ContextSearchCallerPolicy } from "./sources/types.js";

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

const FTS_ONLY_PROFILE = {
  limits: { fts5: 10, skills: 0, tools: 0, flows: 0, triggers: 0, fold: 0, forge_templates: 0, agents: 0 },
  skillsCeiling: 0,
  foldCeilings: { rawFetch: 0, hardCeiling: 0 },
  types: ALL_FTS5_TYPES,
  verbose: false,
  relaxed: false,
};

async function runPlan(agentId: string, callerPolicy: ContextSearchCallerPolicy) {
  const plan = await planSearch(agentId, { keywords: "note" }, FTS_ONLY_PROFILE, undefined, undefined, callerPolicy);
  expect(plan.kind).toBe("planned");
  if (plan.kind !== "planned") {
    return [];
  }
  const run = await runPlannedSources(plan.planned, plan.angles);
  return run.buckets[0]?.results ?? [];
}

describe("FTS5 workspace scoping when projectScope is undefined", () => {
  beforeEach(() => {
    stubs.querySearchIndex.mockReset();
    stubs.buildContextSearchResourceScope.mockReset().mockReturnValue({
      memoryRelations: new Map(),
      memoryPolicies: new Map(),
      workspaceRelations: new Map(),
      workspaceConnections: new Map([["ws-global", { entityId: "ws-global", global: true }]]),
      ownedWorkspaceIds: new Set(["ws-own"]),
      memoryInheritedDepths: new Map(),
      workspaceInheritedDepths: new Map(),
    });
    stubs.resolveAgentLocalResourcePrincipal.mockReset().mockReturnValue("local");
    stubs.isAgentJailed.mockReset().mockReturnValue(false);
    stubs.readAgentJailStatus.mockReset().mockReturnValue("not_jailed");
    stubs.resolveAgentProfileId.mockReset().mockReturnValue("worker");
    stubs.listSharesForAgent.mockReset().mockReturnValue([]);
    stubs.isOutsideTurnForGate.mockReset().mockReturnValue(false);
    stubs.querySearchIndex.mockResolvedValue({
      hits: [
        wsHit("ws-own", "notes/own.md", "own workspace note"),
        wsHit("ws-global", "docs/shared.md", "global shared handbook"),
        wsHit("ws-sandbox-share", "kb/faq.md", "shared sandbox kb"),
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

  it("keeps owner main unprojected search unscoped so another agent's workspace file is found", async () => {
    stubs.resolveAgentProfileId.mockReturnValue("main");
    const hits = await runPlan("main", { kind: "agent", senderIsOwner: true, runId: "run-owner" });
    const paths = hits.map((r) => r.path);
    expect(paths).toContain("ws:ws-own notes/own.md");
    expect(paths).toContain("ws:ws-other-agent private/diary.md");
    expect(paths).toContain("ws:ws-project-private secrets/plan.md");
    expect(stubs.querySearchIndex.mock.calls[0]?.[0]).not.toHaveProperty("workspaceIds");
  });

  it("scopes a non-owner-sent turn on a full-local agent so private workspaces stay excluded", async () => {
    stubs.resolveAgentProfileId.mockReturnValue("main");
    const hits = await runPlan("main", { kind: "agent", senderIsOwner: false });
    const paths = hits.map((r) => r.path);
    expect(paths).toContain("ws:ws-own notes/own.md");
    expect(paths).toContain("ws:ws-global docs/shared.md");
    expect(paths).not.toContain("ws:ws-project-private secrets/plan.md");
    expect(paths).not.toContain("ws:ws-other-agent private/diary.md");
    expect(hits.some((r) => r.type === "job")).toBe(true);
    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceIds: ["ws-global", "ws-own"] }),
      expect.anything(),
    );
  });

  it("scopes an outside turn flagged by runId even when senderIsOwner is true", async () => {
    stubs.resolveAgentProfileId.mockReturnValue("main");
    stubs.isOutsideTurnForGate.mockReturnValue(true);
    const hits = await runPlan("main", { kind: "agent", senderIsOwner: true, runId: "run-group-outside" });
    const paths = hits.map((r) => r.path);
    expect(paths).toContain("ws:ws-own notes/own.md");
    expect(paths).toContain("ws:ws-global docs/shared.md");
    expect(paths).not.toContain("ws:ws-project-private secrets/plan.md");
    expect(paths).not.toContain("ws:ws-other-agent private/diary.md");
  });

  it("scopes a sandboxed agent to its own workspace plus explicit sandbox shares even on an owner turn", async () => {
    stubs.resolveAgentLocalResourcePrincipal.mockReturnValue("sandboxed");
    stubs.isAgentJailed.mockReturnValue(true);
    stubs.readAgentJailStatus.mockReturnValue("jailed");
    stubs.listSharesForAgent.mockReturnValue([
      { agentId: "support-bot", workspaceId: "ws-sandbox-share", sharedAt: "2026-12-13T00:00:00Z", sharedBy: "main" },
    ]);

    const hits = await runPlan("support-bot", { kind: "agent", senderIsOwner: true });
    const paths = hits.map((r) => r.path);
    expect(paths).toContain("ws:ws-own notes/own.md");
    expect(paths).toContain("ws:ws-sandbox-share kb/faq.md");
    expect(paths).not.toContain("ws:ws-global docs/shared.md");
    expect(paths).not.toContain("ws:ws-project-private secrets/plan.md");
    expect(paths).not.toContain("ws:ws-other-agent private/diary.md");
    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceIds: ["ws-own", "ws-sandbox-share"] }),
      expect.anything(),
    );
  });

  it("scopes a public-profile agent even if unjailed and on an owner turn", async () => {
    stubs.resolveAgentProfileId.mockReturnValue("public");
    const hits = await runPlan("public-helper", { kind: "agent", senderIsOwner: true });
    const paths = hits.map((r) => r.path);
    expect(paths).toContain("ws:ws-own notes/own.md");
    expect(paths).not.toContain("ws:ws-other-agent private/diary.md");
    expect(paths).not.toContain("ws:ws-project-private secrets/plan.md");
    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceIds: ["ws-own"] }),
      expect.anything(),
    );
  });

  it("excludes every workspace_file hit for an imported agent without a local resource principal", async () => {
    stubs.resolveAgentLocalResourcePrincipal.mockReturnValue("none");
    const hits = await runPlan("remote-peer-agent", { kind: "agent", senderIsOwner: true });
    expect(hits.filter((r) => r.type === "workspace_file")).toEqual([]);
    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceIds: [] }),
      expect.anything(),
    );
  });

  it("keeps operator searches unrestricted across workspaces when unprojected", async () => {
    const hits = await runPlan("main", { kind: "operator", kinds: ["memory"] });
    expect(hits.map((r) => r.path)).toContain("ws:ws-project-private secrets/plan.md");
    expect(hits.map((r) => r.path)).toContain("ws:ws-other-agent private/diary.md");
    expect(stubs.querySearchIndex.mock.calls[0]?.[0]).not.toHaveProperty("workspaceIds");
  });

  it("JSON-quotes type and date bounds when constructing the search filter", async () => {
    await searchFts5(
      "note",
      ["job"],
      10,
      '2026-04-01"extra',
      "2026-04-30\\end",
      undefined,
      undefined,
      undefined,
      { agentId: "alpha" },
      { requesterAgentId: "alpha", publicChats: false },
    );

    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({
        filter: 'type = "job" AND updated_at >= "2026-04-01\\"extra" AND updated_at <= "2026-04-30\\\\end"',
      }),
      undefined,
    );
  });
});
