/**
 * End-to-end regression suite for compact named-only source summaries and
 * scoped read-only discovery (`context_search({ action: "named_sources" })`)
 * across all caller surfaces (T-7167e40c142b):
 * - Native `context_search` (minimal `attach: []` / `limit: 1`, default
 *   hydrated output, and `raw: true`): repeated calls emit one compact count +
 *   `context_search({ action: "named_sources" })` hint instead of repeating
 *   the 45-source UUID directory, and stay discoverable after compaction.
 * - Real read-only harness MCP registration (`readOnly: true` via
 *   `connectHarnessSession`): `context_connections` is NOT exposed or callable
 *   and management actions (`sources`, `add_defaults`) remain refused, while
 *   `context_search({ action: "named_sources" })` lists ONLY reachable refs.
 * - Restricted custom tool allow/deny (`allow: ["context_search"]`,
 *   `deny: ["context_connections"]`) and restricted project access: never
 *   reveals another project's or another agent's private spaces.
 * - Workspace round-trip: `action: "named_sources"` emits the workspace's
 *   actual Fold `sourceId`/`fold:<slug>` ref (never the workspace UUID `id`),
 *   passing the workspace UUID is refused, and passing the returned ref
 *   searches the workspace.
 * - Actionable non-directory warnings (Fold errors, unindexed spaces) stay
 *   visible alongside the compact summary; operator MCP `memory_search` still
 *   points strictly to `memory_spaces`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  getClientForSource: vi.fn(),
  compactionCount: 0,
  judgeScoreByContains: new Map<string, number>(),
  harnessReadOnly: true,
  configAgents: [
    { id: "main" },
    { id: "claude", tools: { allow: ["*"] } },
    { id: "restricted", tools: { allow: ["context_search"], deny: ["context_connections"] } },
  ] as Array<Record<string, unknown>>,
}));

vi.mock("../../runtime/src/context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/context-sources/service.js")>()),
  getClientForSource: stubs.getClientForSource,
}));
vi.mock("../../runtime/src/sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/sessions/session-files.js")>()),
  loadSessionMetaPoint: () => ({ compactionCount: stubs.compactionCount }),
}));
vi.mock("../../runtime/src/agents/routing/helper-model.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/routing/helper-model.runtime.js")>()),
  createHelperModelChooser: () => ({
    choose: () => ({ kind: "judgement" as const, provider: "typesafe", model: "jev-1.13.0", step: "judgement" }),
    noModelReason: () => undefined,
  }),
}));
vi.mock("../../runtime/src/judge/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/judge/service.js")>()),
  prepareJudgeTarget: async () => ({ target: { provider: "typesafe", model: "jev-1.13.0" } }),
  judge: async (input: { questions: Record<string, { instructions?: string }> }) => ({
    model: "jev-1.13.0",
    latencyMs: 5,
    answers: Object.fromEntries(
      Object.entries(input.questions).map(([key, question]) => {
        let noul = 0.84;
        for (const [needle, score] of stubs.judgeScoreByContains) {
          if ((question.instructions ?? "").includes(needle)) {
            noul = score;
          }
        }
        return [key, { type: "noul" as const, noul }];
      }),
    ),
  }),
}));
vi.mock("../../runtime/src/config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/config/config.js")>()),
  loadConfig: () => ({ agents: { list: stubs.configAgents } }),
}));
vi.mock("../../runtime/src/agents/agent-harness/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime/src/agents/agent-harness/store.js")>();
  return {
    ...actual,
    getAgentHarness: (agentId: string) =>
      agentId === "claude"
        ? { ...actual.defaultAgentHarnessRow("claude", "claude"), readOnly: stubs.harnessReadOnly }
        : undefined,
  };
});
vi.mock("../../runtime/src/mcp-server/harness-session/standing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/mcp-server/harness-session/standing.js")>()),
  readHarnessSessionStanding: vi.fn(() => ({ ok: true, displayName: "agent:claude:acp:ro-search" })),
}));
vi.mock("../../runtime/src/gateway/session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/gateway/session-utils.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    cfg: {},
    storePath: "",
    store: {},
    canonicalKey: sessionKey,
    entry: sessionKey.startsWith("agent:claude:acp:") ? { sessionId: "s-ro", acp: { agent: "claude" } } : undefined,
  }),
}));
vi.mock("../../runtime/src/plugins/tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../runtime/src/plugins/tools.js")>();
  const { createContextConnectionsTool } = await import("../../runtime/src/context-connections/tool.js");
  const { createContextSearchTool: buildSearchTool } = await import("../../runtime/src/search/context-search.js");
  return {
    ...actual,
    resolvePluginTools: (params: { context: { agentId?: string; workspaceDir?: string; sessionKey?: string } }) => {
      const agentId = params.context.agentId ?? "main";
      const sessionKey = params.context.sessionKey;
      return [
        buildSearchTool(agentId, params.context.workspaceDir, sessionKey),
        createContextConnectionsTool(agentId, sessionKey),
      ];
    },
  };
});
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({ run: async () => ({}), close: async () => undefined }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import { createProject, setSessionProjectId } from "player-one/plugin-sdk/projects";
import { setProjectSources, upsertSource } from "../../runtime/src/context-sources/service.js";
import { openAgentToolDoor } from "../../runtime/src/gateway/agent-tool-door.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "../../runtime/src/mcp-server/harness-session/credential.js";
import { connectHarnessSession } from "../../runtime/src/mcp-server/harness-session/in-process.test-helpers.js";
import { resetMcpRateLimitsForTests } from "../../runtime/src/mcp-server/request-budget.js";
import { setProjectMemoryAccess } from "../../runtime/src/memory-space-registry/attach.js";
import { saveConnectedMemorySpace } from "../../runtime/src/memory-space-registry/store.js";
import {
  closePlayerOneDb,
  getPlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { setKnowledgeSetting } from "../../runtime/src/projects/knowledge-settings.js";
import { setProjectLink } from "../../runtime/src/projects/store.js";
import { resetExplanationsForTests } from "../../runtime/src/search/context-search-explained.js";
import { createContextSearchTool } from "../../runtime/src/search/context-search.js";
import { runHarnessSearch } from "../../runtime/src/search/harness-search.js";

const PUBLIC_HOST = "arc.example.com";
const SESSION_KEY = "agent:main:aa:compact-directory-session";
const RO_HARNESS_SESSION = "agent:claude:acp:ro-search";
const FOLD_ONLY = {
  fts5: 0,
  skills: 0,
  flows: 0,
  triggers: 0,
  tools: 0,
  forge_templates: 0,
  agents: 0,
  fold: 3,
};

let directory: string;
let searchedProjects: string[];

function textOfToolResult(result: unknown): string {
  if (typeof result === "string") {
    return result;
  }
  const content = (result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content;
  return content?.find((part) => part.type === "text")?.text ?? "";
}

function seedMemorySpace(opts: {
  slug: string;
  title: string;
  projectId: string | null;
  summary?: string;
  owners?: string[];
  spaceKind?: "shared" | "agent";
  ownerAgentId?: string | null;
}): { memoryId: string; ref: string; foldProjectId: string | null; indexedRoot: string } {
  const systemRoot = join(directory, "spaces", opts.slug);
  const indexedRoot = join(systemRoot, "memory");
  mkdirSync(join(indexedRoot, "decisions"), { recursive: true });
  writeFileSync(
    join(indexedRoot, "decisions", "architecture.md"),
    `# Architecture\nRecorded decision in ${opts.slug}.\n`,
  );
  const now = new Date().toISOString();
  const foldSlug = opts.projectId ? `${opts.slug}-fold` : null;
  const spaceKind = opts.spaceKind ?? "shared";
  const ownerAgentId = opts.ownerAgentId ?? null;
  getDb()
    .prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, title, summary, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
    ) VALUES (?, ?, ?, 'internal', NULL, ?, ?, '[]', ?, ?, ?, 0, ?, ?, ?, ?)`)
    .run(
      opts.slug,
      directory,
      systemRoot,
      opts.title,
      opts.summary ?? `${opts.title} notes`,
      JSON.stringify({ audience: "internal", owners: opts.owners ?? [], agents: {} }),
      foldSlug,
      opts.projectId,
      now,
      now,
      spaceKind,
      ownerAgentId,
    );
  const memoryId = (
    getDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = ?").get(opts.slug) as { memory_id: string }
  ).memory_id;
  if (foldSlug && opts.projectId) {
    upsertSource({
      id: `fold:${foldSlug}`,
      type: "fold",
      name: foldSlug,
      config: { slug: foldSlug, projectId: opts.projectId },
    });
  }
  return { memoryId, ref: `arc://${PUBLIC_HOST}/${memoryId}`, foldProjectId: opts.projectId, indexedRoot };
}

function seedManyNamedOnlyProject(namedOnlyCount = 45) {
  const project = createProject({ name: "Arc Engineering" });
  setSessionProjectId(SESSION_KEY, project.id);

  // Automatic space searched on every call.
  const autoSpace = seedMemorySpace({
    slug: "core-notes",
    title: "Core Engineering Memory",
    projectId: "0b6f0c1e-5d52-4f7a-9d1c-000000000001",
    summary: "Core engineering decisions",
  });
  setProjectMemoryAccess({ projectId: project.id, memoryId: autoSpace.memoryId, linkPolicy: "use" });

  // Unconnected space and another project's space: must stay unreachable and hidden.
  const otherProject = createProject({ name: "Other Team" });
  const unconnected = seedMemorySpace({
    slug: "secret-other-team",
    title: "Other Team Private Memory",
    projectId: "0b6f0c1e-5d52-4f7a-9d1c-000000000002",
  });
  setProjectMemoryAccess({ projectId: otherProject.id, memoryId: unconnected.memoryId, linkPolicy: "use" });
  setKnowledgeSetting({
    projectId: otherProject.id,
    itemType: "memory",
    itemId: unconnected.memoryId,
    searchMode: "named",
  });

  // Another agent's private primary space: unreachable for other callers even in the same installation.
  const otherAgentPrivate = seedMemorySpace({
    slug: "other-agent-private",
    title: "Other Agent Private Notes",
    projectId: "0b6f0c1e-5d52-4f7a-9d1c-000000000003",
    owners: ["someone-else"],
    spaceKind: "agent",
    ownerAgentId: "someone-else",
  });

  // External account for Fold Community repository spaces.
  getPlayerOneDb()
    .prepare(
      `INSERT INTO memory_accounts (id, provider, name, url, place, confirmed_at, created_at, updated_at)
       VALUES ('fold-community:1', 'fold-community', 'Our Fold', 'https://fold.example.com', 'automatic', 1, 1, 1)`,
    )
    .run();

  const namedOnlyRefs: string[] = [];
  const namedOnlyBySlug = new Map<string, { ref: string; foldProjectId: string }>();
  const instanceNamedCount = Math.floor(namedOnlyCount / 2);
  for (let i = 0; i < instanceNamedCount; i++) {
    const slug = `div-space-${String(i).padStart(2, "0")}`;
    const foldProjectId = `0b6f0c1e-5d52-4f7a-9d1c-2000000000${String(i).padStart(2, "0")}`;
    const space = seedMemorySpace({
      slug,
      title: `Division ${String(i).padStart(2, "0")} Memory`,
      projectId: foldProjectId,
      summary: `Decisions and runbooks for division ${i}`,
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: space.memoryId, linkPolicy: "use" });
    setKnowledgeSetting({
      projectId: project.id,
      itemType: "memory",
      itemId: space.memoryId,
      searchMode: "named",
    });
    namedOnlyRefs.push(space.ref);
    namedOnlyBySlug.set(slug, { ref: space.ref, foldProjectId });
  }

  for (let i = instanceNamedCount; i < namedOnlyCount; i++) {
    const slug = `repo-space-${String(i).padStart(2, "0")}`;
    const spaceId = `0b6f0c1e-5d52-4f7a-9d1c-3000000000${String(i).padStart(2, "0")}`;
    upsertSource({
      id: `manual-fold:${slug}`,
      type: "fold",
      name: slug,
      config: { slug, projectId: spaceId },
    });
    const connected = saveConnectedMemorySpace({
      provider: "fold-community",
      spaceId,
      title: `Repository ${String(i).padStart(2, "0")} (example-org/${slug})`,
      account: "fold-community:1",
      indexSource: `manual-fold:${slug}`,
      repository: { owner: "example-org", repo: slug, branch: "main" },
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: connected.id, linkPolicy: "use" });
    const ref = `fold-community://fold.example.com/${spaceId}`;
    namedOnlyRefs.push(ref);
    namedOnlyBySlug.set(slug, { ref, foldProjectId: spaceId });
  }

  return { project, otherProject, autoSpace, unconnected, otherAgentPrivate, namedOnlyRefs, namedOnlyBySlug };
}

function extractRef(listing: string, needle: string): string | undefined {
  const line = listing.split("\n").find((row) => row.startsWith("- ") && row.includes(needle));
  return line ? /ref:\s*(\S+)/.exec(line)?.[1] : undefined;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-search-compact-dir-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("PLAYER_ONE_PUBLIC_URL", `https://${PUBLIC_HOST}`);
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  resetExplanationsForTests();
  resetHarnessSessionCredentialsForTests();
  resetMcpRateLimitsForTests();
  stubs.compactionCount = 0;
  stubs.harnessReadOnly = true;
  stubs.judgeScoreByContains.clear();
  searchedProjects = [];

  stubs.getClientForSource.mockReset().mockImplementation(async () => ({
    search: async (project: string) => {
      searchedProjects.push(project);
      return {
        query: "q",
        results: [
          {
            id: `${project}:doc.md:1`,
            title: "Architecture decision",
            content: `Recorded decision in ${project}.`,
            snippet: `Recorded decision in ${project}.`,
            score: 0.85,
            combined_score: 0.85,
            metadata: { file_path: "decisions/architecture.md" },
            line_start: 1,
            line_end: 2,
          },
        ],
      };
    },
  }));
});

afterEach(() => {
  resetExplanationsForTests();
  resetHarnessSessionCredentialsForTests();
  resetMcpRateLimitsForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("native, hydrated, harness and MCP compact named-only source directory", () => {
  it("keeps repeated minimal, hydrated and raw searches compact, discovers refs via action=named_sources, and survives compaction", async () => {
    const { autoSpace, unconnected, otherAgentPrivate, namedOnlyRefs, namedOnlyBySlug } = seedManyNamedOnlyProject(45);
    const searchTool = createContextSearchTool("main", undefined, SESSION_KEY);
    const expectedSummary =
      '45 named-only memory spaces (list refs with context_search({ action: "named_sources" }), then pass in `sources`)';

    // 1. Successive ordinary ranked searches with attach: [] and limit: 1.
    const first = textOfToolResult(
      await searchTool.execute("c1", {
        brief: "Checking core engineering decisions.",
        query: "architecture decision",
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    const second = textOfToolResult(
      await searchTool.execute("c2", {
        brief: "Checking a second core engineering decision.",
        query: "architecture decision",
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(searchedProjects).toEqual([autoSpace.foldProjectId, autoSpace.foldProjectId]);

    for (const output of [first, second]) {
      const notSearchedLine = output.split("\n").find((line) => line.startsWith("Not searched:"));
      expect(notSearchedLine).toBe(`Not searched: ${expectedSummary}`);
      expect(Buffer.byteLength(notSearchedLine!, "utf8")).toBeLessThan(160);
      expect(output).not.toContain("memory_spaces for refs");
      expect(output).not.toContain("context_connections");
      for (const ref of namedOnlyRefs) {
        expect(output).not.toContain(ref);
      }
    }
    expect(first).toContain("Unranked full list:");
    expect(second).not.toContain("Unranked full list:");

    // 2. Default hydrated output (omitting `attach` — inlines real note text, still compact footer).
    const hydrated1 = textOfToolResult(
      await searchTool.execute("c-hyd-1", {
        brief: "Need the full architecture decision text.",
        query: "architecture decision",
        attach: ["memory"],
        providers: FOLD_ONLY,
      }),
    );
    const hydrated2 = textOfToolResult(
      await searchTool.execute("c-hyd-2", {
        brief: "Checking architecture decision again.",
        query: "architecture decision",
        attach: ["memory"],
        providers: FOLD_ONLY,
      }),
    );
    expect(hydrated1).toContain("Recorded decision in core-notes.");
    for (const output of [hydrated1, hydrated2]) {
      expect(output).toContain(`Not searched: ${expectedSummary}`);
      for (const ref of namedOnlyRefs) {
        expect(output).not.toContain(ref);
      }
    }

    // 3. Raw mode emits the same compact Skipped summary.
    const raw = textOfToolResult(
      await searchTool.execute("c3", {
        query: "architecture decision",
        raw: true,
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(raw.split("\n").find((line) => line.startsWith("Skipped:"))).toBe(`Skipped: ${expectedSummary}`);
    for (const ref of namedOnlyRefs) {
      expect(raw).not.toContain(ref);
    }

    // 4. Compaction boundary: discoverability persists after compactionCount increments.
    stubs.compactionCount = 1;
    const afterCompaction = textOfToolResult(
      await searchTool.execute("c4", {
        brief: "Finding decisions after context compaction.",
        query: "architecture decision",
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(afterCompaction).toContain("Unranked full list:");
    expect(afterCompaction).toContain(`Not searched: ${expectedSummary}`);
    for (const ref of namedOnlyRefs) {
      expect(afterCompaction).not.toContain(ref);
    }

    // 5. Follow the exact on-demand hint (`action: "named_sources"`): lists ONLY reachable refs.
    const allNamed = textOfToolResult(await searchTool.execute("c5", { action: "named_sources" }));
    expect(allNamed).toContain("45 named-only sources searchable from this chat");
    expect(allNamed).not.toContain(unconnected.ref);
    expect(allNamed).not.toContain("Other Team Private Memory");
    expect(allNamed).not.toContain(otherAgentPrivate.ref);
    expect(allNamed).not.toContain("Other Agent Private Notes");

    const filteredDiv = textOfToolResult(
      await searchTool.execute("c6", { action: "named_sources", query: "div-space-10" }),
    );
    const divRef = extractRef(filteredDiv, "Division 10 Memory");
    expect(divRef).toBe(namedOnlyBySlug.get("div-space-10")!.ref);

    searchedProjects = [];
    const targeted = textOfToolResult(
      await searchTool.execute("c7", {
        brief: "Reading division 10 decisions.",
        query: "architecture decision",
        sources: [divRef!],
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(searchedProjects).toEqual([namedOnlyBySlug.get("div-space-10")!.foldProjectId]);
    expect(targeted).not.toContain("named-only memory space");

    // Repository space round-trip via action=named_sources.
    const filteredRepo = textOfToolResult(
      await searchTool.execute("c8", { action: "named_sources", query: "Repository 30" }),
    );
    const repoRef = extractRef(filteredRepo, "Repository 30");
    expect(repoRef).toBe(namedOnlyBySlug.get("repo-space-30")!.ref);

    searchedProjects = [];
    await searchTool.execute("c9", {
      brief: "Reading repository 30 notes.",
      query: "architecture decision",
      sources: [repoRef!],
      attach: [],
      limit: 1,
      providers: FOLD_ONLY,
    });
    expect(searchedProjects).toEqual([namedOnlyBySlug.get("repo-space-30")!.foldProjectId]);

    // Unconnected space stays refused.
    searchedProjects = [];
    const forbidden = textOfToolResult(
      await searchTool.execute("c10", {
        brief: "Trying an unconnected space.",
        query: "architecture decision",
        sources: [unconnected.ref],
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(searchedProjects).not.toContain(unconnected.foldProjectId);
    expect(forbidden).toContain("Not searchable from this chat:");

    // Operator MCP `memory_search` points strictly to `memory_spaces`, never `named_sources` or `context_connections`.
    const operatorMcp = await runHarnessSearch(
      { kind: "operator", kinds: ["memory"] },
      {
        brief: "Checking core engineering decisions from MCP memory_search.",
        query: "architecture decision",
        limit: 1,
      },
    );
    expect(operatorMcp.text).toContain(
      "Not searched: 23 named-only memory spaces (call memory_spaces for refs, then pass in `sources`)",
    );
    expect(operatorMcp.text).not.toContain("context_connections");
    expect(operatorMcp.text).not.toContain("named_sources");
    const repoRefs = namedOnlyRefs.filter((ref) => ref.startsWith("fold-community://"));
    expect(repoRefs).toHaveLength(23);
    for (const ref of repoRefs) {
      expect(operatorMcp.text).not.toContain(ref);
    }
  });

  it("works end-to-end through actual read-only harness MCP registration without exposing context_connections or mutations", async () => {
    const { project, unconnected, otherAgentPrivate, namedOnlyRefs, namedOnlyBySlug } = seedManyNamedOnlyProject(12);
    setSessionProjectId(RO_HARNESS_SESSION, project.id);
    ensureHarnessSessionCredential({
      sessionKey: RO_HARNESS_SESSION,
      starterSessionKey: "agent:main:main",
      agent: "claude",
    });

    const client = await connectHarnessSession(RO_HARNESS_SESSION);
    try {
      const { tools } = await client.listTools();
      const toolNames = tools.map((tool) => tool.name);
      expect(toolNames).toContain("context_search");
      // Read-only harness must NOT be served `context_connections` (or its mutations).
      expect(toolNames).not.toContain("context_connections");

      const searchToolSchema = tools.find((tool) => tool.name === "context_search");
      const actionProp = (searchToolSchema?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined)
        ?.action;
      expect(actionProp?.enum).toEqual(["search", "read", "named_sources"]);

      // Direct call to context_connections fails closed on a read-only harness.
      const connAttempt = await client.callTool({
        name: "context_connections",
        arguments: { action: "inspect", kind: "memory_spaces", membership: "linked" },
      });
      expect(connAttempt.isError).toBe(true);

      // Management actions on context_search remain refused on session MCP.
      for (const blocked of [{ action: "sources" }, { action: "add_defaults", sourceIds: ["fold:core-notes-fold"] }]) {
        const refused = await client.callTool({ name: "context_search", arguments: blocked });
        expect(refused.isError).toBe(true);
      }

      // Ordinary search through real read-only harness MCP returns compact summary pointing to named_sources.
      const searchRes = await client.callTool({
        name: "context_search",
        arguments: {
          brief: "Checking core engineering decisions from read-only harness.",
          query: "architecture decision",
          limit: 1,
          providers: FOLD_ONLY,
        },
      });
      expect(searchRes.isError).toBeFalsy();
      const searchText = textOfToolResult(searchRes);
      expect(searchText).toContain(
        'Not searched: 12 named-only memory spaces (list refs with context_search({ action: "named_sources" }), then pass in `sources`)',
      );
      for (const ref of namedOnlyRefs) {
        expect(searchText).not.toContain(ref);
      }

      // Follow the hint through the SAME read-only harness MCP client: scoped strictly to reachable sources.
      const listRes = await client.callTool({
        name: "context_search",
        arguments: { action: "named_sources" },
      });
      expect(listRes.isError).toBeFalsy();
      const listText = textOfToolResult(listRes);
      expect(listText).toContain("12 named-only sources searchable from this chat");
      expect(listText).not.toContain(unconnected.ref);
      expect(listText).not.toContain(otherAgentPrivate.ref);

      const targetRef = extractRef(listText, "Division 02 Memory");
      expect(targetRef).toBe(namedOnlyBySlug.get("div-space-02")!.ref);

      searchedProjects = [];
      const targetedRes = await client.callTool({
        name: "context_search",
        arguments: {
          brief: "Reading division 02 decisions from read-only harness.",
          query: "architecture decision",
          sources: [targetRef!],
          limit: 1,
          providers: FOLD_ONLY,
        },
      });
      expect(targetedRes.isError).toBeFalsy();
      expect(searchedProjects).toEqual([namedOnlyBySlug.get("div-space-02")!.foldProjectId]);
    } finally {
      await client.close();
    }
  });

  it("preserves discovery under restricted custom tool allow/deny and restricted project access", async () => {
    const { project, unconnected, otherAgentPrivate, namedOnlyBySlug } = seedManyNamedOnlyProject(6);
    const restrictedSession = "agent:restricted:aa:scoped-policy";
    setSessionProjectId(restrictedSession, project.id);

    // Real agent tool door with custom allow: ["context_search"], deny: ["context_connections"].
    const door = openAgentToolDoor({
      cfg: { agents: { list: stubs.configAgents } } as never,
      sessionKey: restrictedSession,
      clampToAgentAllowlist: true,
      turn: { senderIsOwner: false },
    });
    expect(door.ok).toBe(true);
    if (!door.ok) {
      return;
    }
    const servedNames = door.tools.map((tool) => tool.name);
    expect(servedNames).toContain("context_search");
    expect(servedNames).not.toContain("context_connections");

    const servedSearch = door.tools.find((tool) => tool.name === "context_search")!;
    const searchText = textOfToolResult(
      await servedSearch.execute("r1", {
        brief: "Checking core engineering decisions under restricted tool policy.",
        query: "architecture decision",
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(searchText).toContain(
      'Not searched: 6 named-only memory spaces (list refs with context_search({ action: "named_sources" }), then pass in `sources`)',
    );

    const listText = textOfToolResult(await servedSearch.execute("r2", { action: "named_sources" }));
    expect(listText).toContain("6 named-only sources searchable from this chat");
    // Another project's named-only space and another agent's private space must never be revealed.
    expect(listText).not.toContain(unconnected.ref);
    expect(listText).not.toContain("Other Team Private Memory");
    expect(listText).not.toContain(otherAgentPrivate.ref);
    expect(listText).not.toContain("Other Agent Private Notes");

    const allowedRef = extractRef(listText, "Division 01 Memory");
    expect(allowedRef).toBe(namedOnlyBySlug.get("div-space-01")!.ref);
    searchedProjects = [];
    await servedSearch.execute("r3", {
      brief: "Searching allowed named-only space under restricted policy.",
      query: "architecture decision",
      sources: [allowedRef!],
      attach: [],
      limit: 1,
      providers: FOLD_ONLY,
    });
    expect(searchedProjects).toEqual([namedOnlyBySlug.get("div-space-01")!.foldProjectId]);
  });

  it("round-trips a named-only workspace using its Fold sourceId (not workspace UUID id)", async () => {
    const project = createProject({ name: "Design Project" });
    const wsSession = "agent:main:aa:workspace-roundtrip";
    setSessionProjectId(wsSession, project.id);

    const workspaceUuid = "ws-uuid-9999-aaaa-bbbb-ccccddddeeee";
    const workspaceFoldProjectId = "0b6f0c1e-5d52-4f7a-9d1c-888888888888";
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt, foldProjectId)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        workspaceUuid,
        "design-docs",
        "Design Docs",
        "Product specs and wireframes",
        join(directory, "ws-design"),
        now,
        now,
        workspaceFoldProjectId,
      );
    upsertSource({
      id: "fold:design-docs",
      type: "fold",
      name: "design-docs",
      description: "Design Docs index",
      config: { slug: "design-docs", projectId: workspaceFoldProjectId },
    });
    setProjectLink({ projectId: project.id, entityType: "workspace", entityId: workspaceUuid, access: "use" });
    setKnowledgeSetting({
      projectId: project.id,
      itemType: "workspace",
      itemId: workspaceUuid,
      searchMode: "named",
    });

    const searchTool = createContextSearchTool("main", undefined, wsSession);

    // Ordinary search omits the named-only workspace and prints compact hint without UUID.
    const ordinary = textOfToolResult(
      await searchTool.execute("w1", {
        brief: "Looking for design specs.",
        query: "architecture decision",
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(ordinary).toContain(
      'Not searched: 1 named-only workspace (list refs with context_search({ action: "named_sources" }), then pass in `sources`)',
    );
    expect(ordinary).not.toContain(workspaceUuid);
    expect(searchedProjects).toEqual([]);

    // Discovery returns the usable Fold ref (`fold:design-docs`), NEVER the workspace UUID `id`.
    const listing = textOfToolResult(await searchTool.execute("w2", { action: "named_sources" }));
    expect(listing).toContain("Design Docs");
    expect(listing).not.toContain(workspaceUuid);
    const workspaceRef = extractRef(listing, "Design Docs");
    expect(workspaceRef).toBe("fold:design-docs");

    // Passing workspace UUID `id` is refused; passing the emitted `fold:design-docs` searches the workspace.
    searchedProjects = [];
    const byUuid = textOfToolResult(
      await searchTool.execute("w3", {
        brief: "Trying workspace UUID.",
        query: "architecture decision",
        sources: [workspaceUuid],
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(byUuid).toContain("Not searchable from this chat:");
    expect(searchedProjects).toEqual([]);

    searchedProjects = [];
    const bySourceRef = textOfToolResult(
      await searchTool.execute("w4", {
        brief: "Searching workspace by its discovered Fold ref.",
        query: "architecture decision",
        sources: [workspaceRef!],
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(searchedProjects).toEqual([workspaceFoldProjectId]);
    expect(bySourceRef).not.toContain("named-only workspace");
    expect(bySourceRef).toContain(`Recorded decision in ${workspaceFoldProjectId}.`);
  });

  it("retains actionable non-directory warnings and names mixed kinds when standalone sources are also named-only", async () => {
    const { project, autoSpace } = seedManyNamedOnlyProject(10);

    // Add an unindexed automatic space (actionable warning).
    const unindexed = seedMemorySpace({
      slug: "unindexed-ops",
      title: "Unindexed Ops",
      projectId: null,
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: unindexed.memoryId, linkPolicy: "use" });

    // Add a standalone Fold source set to named-only so kinds are mixed.
    upsertSource({
      id: "fold:extra-code",
      type: "fold",
      name: "extra-code",
      config: { slug: "extra-code", projectId: "0b6f0c1e-5d52-4f7a-9d1c-999999999999" },
    });
    getPlayerOneDb().prepare("UPDATE fold_sources SET is_manual = 1 WHERE id = ?").run("fold:extra-code");
    setProjectSources(project.id, ["fold:extra-code"]);
    setKnowledgeSetting({
      projectId: project.id,
      itemType: "source",
      itemId: "fold:extra-code",
      searchMode: "named",
    });

    // Make the automatic space's Fold search fail with a 500 error (actionable warning).
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (foldProject: string) => {
        searchedProjects.push(foldProject);
        if (foldProject === autoSpace.foldProjectId) {
          throw new Error("Fold API POST /projects/core/search failed (500)");
        }
        return { query: "q", results: [] };
      },
    }));

    const searchTool = createContextSearchTool("main", undefined, SESSION_KEY);
    const output = textOfToolResult(
      await searchTool.execute("c-warn", {
        brief: "Checking errors and warnings.",
        query: "deployment status",
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );

    const notSearchedLine = output.split("\n").find((line) => line.startsWith("Not searched:"));
    expect(notSearchedLine).toBeDefined();
    expect(notSearchedLine).toContain("failed (500)");
    expect(notSearchedLine).toContain(`Unindexed Ops (${unindexed.ref}) (no search index here`);
    expect(notSearchedLine).toContain(
      '11 named-only sources (list refs with context_search({ action: "named_sources" }), then pass in `sources`)',
    );
  });

  it("advertises slug and repos in named_sources heading, hints close typos of reachable sources, and never hints inaccessible look-alikes", async () => {
    const { unconnected, otherAgentPrivate, namedOnlyBySlug } = seedManyNamedOnlyProject(6);
    const searchTool = createContextSearchTool("main", undefined, SESSION_KEY);

    // 1. named_sources heading tells callers that `sources` accepts `slug` and `repos` accepts `owner/repo`,
    //    while keeping the canonical `ref` in every row.
    const listing = textOfToolResult(await searchTool.execute("hm-1", { action: "named_sources" }));
    const heading = listing.split("\n")[0];
    expect(heading).toContain("6 named-only sources searchable from this chat");
    expect(heading).toContain("`slug`");
    expect(heading).toContain("`owner/repo` in `repos`");

    const div01 = namedOnlyBySlug.get("div-space-01")!;
    expect(listing).toContain(`ref: ${div01.ref} (memory space, slug: div-space-01)`);

    // Passing the slug directly in `sources` searches the named-only space.
    searchedProjects = [];
    const bySlug = textOfToolResult(
      await searchTool.execute("hm-2", {
        brief: "Searching division 01 by slug.",
        query: "architecture decision",
        sources: ["div-space-01"],
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(bySlug).not.toContain("Not searchable from this chat:");
    expect(searchedProjects).toEqual([div01.foldProjectId]);

    // 2. Near-miss of a reachable named-only UUID: STILL refused, NEVER auto-searched,
    //    and appends a bounded close-match hint with the exact ref and slug.
    const flipHex = (ref: string) => {
      const last = ref.at(-1)!;
      const replacement = last === "a" ? "b" : "a";
      return `${ref.slice(0, -1)}${replacement}`;
    };
    const mistypedReachable = flipHex(div01.ref);
    searchedProjects = [];
    const nearMiss = textOfToolResult(
      await searchTool.execute("hm-3", {
        brief: "Searching with a 1-char typo in a reachable named-only UUID.",
        query: "architecture decision",
        sources: [mistypedReachable],
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    const nearMissLine = nearMiss.split("\n")[0];
    expect(nearMissLine).toContain(
      `Not searchable from this chat: ${mistypedReachable} (unknown source; did you mean ${div01.ref} (slug: div-space-01)?).`,
    );
    // Must NEVER auto-search the hinted named-only source.
    expect(searchedProjects).not.toContain(div01.foldProjectId);

    // 3. Inaccessible look-alikes (another project's space and another agent's private space):
    //    1 char away from real UUIDs, yet MUST NOT receive any `did you mean` hint or leak their ref/slug.
    for (const secret of [unconnected, otherAgentPrivate]) {
      const mistypedSecret = flipHex(secret.ref);
      searchedProjects = [];
      const res = textOfToolResult(
        await searchTool.execute(`hm-secret-${secret.memoryId}`, {
          brief: "Searching with a 1-char typo of an inaccessible space UUID.",
          query: "architecture decision",
          sources: [mistypedSecret],
          attach: [],
          limit: 1,
          providers: FOLD_ONLY,
        }),
      );
      const firstLine = res.split("\n")[0];
      expect(firstLine).toContain(`Not searchable from this chat: ${mistypedSecret} (unknown source).`);
      expect(firstLine).not.toContain("did you mean");
      expect(res).not.toContain(secret.ref);
      expect(searchedProjects).not.toContain(secret.foldProjectId);
    }
  });
});
