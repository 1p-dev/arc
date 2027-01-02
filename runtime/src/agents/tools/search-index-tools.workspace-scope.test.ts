import { beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  querySearchIndex: vi.fn(),
  getSessionProjectId: vi.fn(() => undefined as string | undefined),
  buildContextSearchResourceScope: vi.fn(),
  buildProjectContextSearchScope: vi.fn(),
  resolveAgentLocalResourcePrincipal: vi.fn(() => "local" as "local" | "sandboxed" | "none"),
  isAgentJailed: vi.fn(() => false),
  readAgentJailStatus: vi.fn(() => "not_jailed" as "jailed" | "not_jailed" | "unknown"),
  resolveAgentProfileId: vi.fn(() => "worker"),
  listSharesForAgent: vi.fn(
    () => [] as Array<{ agentId: string; workspaceId: string; sharedAt: string; sharedBy: string }>,
  ),
  isOutsideTurnForGate: vi.fn(() => false),
}));

vi.mock("../../search/search-indexer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../search/search-indexer.js")>()),
  querySearchIndex: stubs.querySearchIndex,
}));

vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../projects/store.js")>()),
  getSessionProjectId: stubs.getSessionProjectId,
}));

vi.mock("../../search/context-search-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../search/context-search-scope.js")>()),
  buildContextSearchResourceScope: stubs.buildContextSearchResourceScope,
  buildProjectContextSearchScope: stubs.buildProjectContextSearchScope,
}));

vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: stubs.resolveAgentLocalResourcePrincipal,
  isAgentJailed: stubs.isAgentJailed,
  readAgentJailStatus: stubs.readAgentJailStatus,
}));

vi.mock("../agent-profiles/resolve.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-profiles/resolve.js")>()),
  resolveAgentProfileId: stubs.resolveAgentProfileId,
}));

vi.mock("../../workspaces/sandbox.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../workspaces/sandbox.js")>()),
  listSharesForAgent: stubs.listSharesForAgent,
}));

vi.mock("./policy/outside-turn-gate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/outside-turn-gate.js")>()),
  isOutsideTurnForGate: stubs.isOutsideTurnForGate,
}));

import { UNTRUSTED_CHAT_NOTICE } from "../../sessions/public-chat.js";
import { createSearchQueryTool } from "./search-index-tools.js";

const WORKSPACE_HITS = [
  { id: "wf-own", type: "workspace_file", workspace_id: "ws-own", workspace_path: "own.md", body: "own" },
  { id: "wf-global", type: "workspace_file", workspace_id: "ws-global", workspace_path: "global.md", body: "global" },
  { id: "wf-share", type: "workspace_file", workspace_id: "ws-share", workspace_path: "share.md", body: "share" },
  { id: "wf-proj", type: "workspace_file", workspace_id: "ws-proj", workspace_path: "proj.md", body: "proj" },
  { id: "wf-other", type: "workspace_file", workspace_id: "ws-other", workspace_path: "other.md", body: "other" },
  { id: "job-1", type: "job", source_id: "job-1", job_id: "job-1", title: "Job", body: "job" },
];

type SearchQueryResponse = {
  status: string;
  hits: Array<Record<string, unknown>>;
  estimatedTotalHits?: number;
};

describe("search_query workspace and project scoping", () => {
  beforeEach(() => {
    stubs.querySearchIndex.mockReset().mockResolvedValue({
      hits: WORKSPACE_HITS,
      query: "secret",
      processingTimeMs: 1,
    });
    stubs.getSessionProjectId.mockReset().mockReturnValue(undefined);
    stubs.buildContextSearchResourceScope.mockReset().mockReturnValue({
      memoryRelations: new Map(),
      memoryPolicies: new Map(),
      workspaceRelations: new Map(),
      workspaceConnections: new Map([["ws-global", { entityId: "ws-global", global: true }]]),
      ownedWorkspaceIds: new Set(["ws-own"]),
      memoryInheritedDepths: new Map(),
      workspaceInheritedDepths: new Map(),
    });
    stubs.buildProjectContextSearchScope.mockReset().mockReturnValue({
      projectId: "proj-1",
      agents: new Set(["main"]),
      workspaces: new Set(["ws-own", "ws-proj"]),
      jobs: new Set(["job-1"]),
      sessions: new Set(["agent:main:aa:1"]),
      flows: new Set(),
      memories: new Set(),
      directFoldSourceIds: [],
      projectSourceBindings: [],
      memoryRelations: new Map(),
      memoryPolicies: new Map(),
      workspaceRelations: new Map(),
      workspaceConnections: new Map(),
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
  });

  it("keeps owner main unprojected search_query unscoped so another agent's workspace file is found", async () => {
    stubs.resolveAgentProfileId.mockReturnValue("main");
    const tool = createSearchQueryTool("main", { senderIsOwner: true, runId: "run-owner" });
    const res = (await tool.execute("call-1", { q: "secret", type: "workspace_file" })) as SearchQueryResponse;

    expect(stubs.querySearchIndex.mock.calls[0]?.[0]).not.toHaveProperty("workspaceIds");
    expect(stubs.querySearchIndex.mock.calls[0]?.[0]).not.toHaveProperty("membership");
    expect(res.hits.map((h) => h.id)).toContain("wf-other");
    expect(res.hits.map((h) => h.id)).toContain("wf-proj");
  });

  it("sends workspaceIds and post-filters private workspaces for a non-owner-sent turn", async () => {
    const tool = createSearchQueryTool("alpha", { senderIsOwner: false });
    const res = (await tool.execute("call-2", { q: "secret" })) as SearchQueryResponse;

    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceIds: ["ws-global", "ws-own"] }),
      expect.anything(),
    );
    const ids = res.hits.map((h) => h.id);
    expect(ids).toContain("wf-own");
    expect(ids).toContain("wf-global");
    expect(ids).toContain("job-1");
    expect(ids).not.toContain("wf-proj");
    expect(ids).not.toContain("wf-other");
  });

  it("scopes a sandboxed agent in search_query to its own workspace plus explicit sandbox shares", async () => {
    stubs.resolveAgentLocalResourcePrincipal.mockReturnValue("sandboxed");
    stubs.isAgentJailed.mockReturnValue(true);
    stubs.readAgentJailStatus.mockReturnValue("jailed");
    stubs.listSharesForAgent.mockReturnValue([
      { agentId: "support-bot", workspaceId: "ws-share", sharedAt: "2026-12-13T00:00:00Z", sharedBy: "main" },
    ]);

    const tool = createSearchQueryTool("support-bot", { senderIsOwner: true });
    const res = (await tool.execute("call-3", { q: "secret" })) as SearchQueryResponse;

    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceIds: ["ws-own", "ws-share"] }),
      expect.anything(),
    );
    const ids = res.hits.map((h) => h.id);
    expect(ids).toContain("wf-own");
    expect(ids).toContain("wf-share");
    expect(ids).not.toContain("wf-global");
    expect(ids).not.toContain("wf-proj");
    expect(ids).not.toContain("wf-other");
  });

  it("excludes every workspace_file hit for an imported agent in search_query", async () => {
    stubs.resolveAgentLocalResourcePrincipal.mockReturnValue("none");
    const tool = createSearchQueryTool("remote-peer", { senderIsOwner: true });
    const res = (await tool.execute("call-4", { q: "secret" })) as SearchQueryResponse;

    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceIds: [] }),
      expect.anything(),
    );
    expect(res.hits.filter((h) => h.type === "workspace_file")).toEqual([]);
  });

  it("sends project membership and filters out-of-project workspace files in a projected chat", async () => {
    stubs.getSessionProjectId.mockReturnValue("proj-1");
    const tool = createSearchQueryTool("main", { sessionKey: "agent:main:aa:1", senderIsOwner: true });
    const res = (await tool.execute("call-5", { q: "secret" })) as SearchQueryResponse;

    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.objectContaining({
        membership: expect.objectContaining({
          workspaces: ["ws-own", "ws-proj"],
          jobs: ["job-1"],
          agents: ["main"],
        }),
      }),
      expect.anything(),
    );
    expect(stubs.querySearchIndex.mock.calls[0]?.[0]).not.toHaveProperty("workspaceIds");
    const ids = res.hits.map((h) => h.id);
    expect(ids).toContain("wf-own");
    expect(ids).toContain("wf-proj");
    expect(ids).not.toContain("wf-other");
    expect(ids).not.toContain("wf-global");
    expect(res.estimatedTotalHits).toBe(res.hits.length);
  });

  it("reports estimatedTotalHits from the filtered hits rather than the raw index count", async () => {
    stubs.getSessionProjectId.mockReturnValue("proj-1");
    stubs.querySearchIndex.mockResolvedValue({
      hits: WORKSPACE_HITS,
      query: "secret",
      processingTimeMs: 1,
      estimatedTotalHits: 99,
    });
    const tool = createSearchQueryTool("main", { sessionKey: "agent:main:aa:1", senderIsOwner: true });
    const res = (await tool.execute("call-6", { q: "secret" })) as SearchQueryResponse;

    expect(res.hits.map((h) => h.id)).toEqual(["wf-own", "wf-proj", "job-1"]);
    expect(res.estimatedTotalHits).toBe(3);
  });

  it("explains client-side and gate timeouts with advice instead of raw transport errors", async () => {
    const tool = createSearchQueryTool("main", { senderIsOwner: true });

    stubs.querySearchIndex.mockRejectedValueOnce(
      new Error("search_indexer_timeout: POST /search did not respond within 10000ms"),
    );
    const transportTimeout = await tool.execute("call-t1", { q: "deploy status" });
    expect(transportTimeout).toMatchObject({
      status: "error",
      error: "search_query_failed",
      message: expect.stringMatching(/timed out.*fewer or rarer words/i),
    });

    const gateTimeout = new Error('timed out (5000ms after admission by gate "search-indexer-read")');
    gateTimeout.name = "GateTimeoutError";
    stubs.querySearchIndex.mockRejectedValueOnce(gateTimeout);
    const gateRes = await tool.execute("call-t2", { q: "deploy status" });
    expect(gateRes).toMatchObject({
      status: "error",
      error: "search_query_failed",
      message: expect.stringMatching(/timed out.*fewer or rarer words/i),
    });
  });

  it("keeps both the untrusted-chat notice and the partial-results notice when both apply", async () => {
    stubs.querySearchIndex.mockResolvedValueOnce({
      hits: [
        {
          id: "msg-pub-1",
          type: "session_message",
          session_key: "agent:support:aa:visitor-1",
          message_role: "user",
          public_chat: 1,
          body: "visitor question about deploy",
        },
      ],
      query: "visitor deploy",
      processingTimeMs: 300,
      partial: true,
    });
    const tool = createSearchQueryTool("main", { senderIsOwner: true });
    const res = await tool.execute("call-partial-untrusted", { q: "visitor deploy", publicChats: true });

    expect(stubs.querySearchIndex).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ acceptPartial: true }),
    );
    expect(res).toMatchObject({
      status: "ok",
      notice: expect.stringContaining(UNTRUSTED_CHAT_NOTICE),
    });
    expect(res).toMatchObject({
      notice: expect.stringMatching(/Partial results: only results with all the words.*wider search ran out of time/i),
    });
  });
});
