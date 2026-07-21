import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const engramBridge = vi.hoisted(() => ({
  activeTarget: null as { slug: string; sessionKey: string } | null,
}));

vi.mock("openclaw/plugin-sdk/engram", () => ({
  getActiveEngramTarget: vi.fn(async () => engramBridge.activeTarget),
}));

vi.mock("../../plugin/src/subagentRuntimeFallback.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({
    run: async () => ({}),
    close: async () => undefined,
  }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import {
  closeEasyDb,
  getEasyDb,
  setEasyDbPathForTests,
} from "../../easyclaw/src/easy-db/database.js";
import { createManualFoldSource } from "../../easyclaw/src/plugin-sdk/context-sources.js";
import {
  getProjectSourceIds,
  listSources,
  upsertSource,
} from "../../plugin/src/context-sources.js";
import { closeDb, getDb, setDbPathForTests } from "../../plugin/src/db.js";
import {
  createProject,
  setSessionProjectId,
} from "../../plugin/src/projects.js";
import { setProjectMemoryAccess } from "../../plugin/src/memory-connections.js";
import {
  buildEngramMemoryCallerPolicy,
  buildProjectContextSearchScope,
  createContextSearchTool,
  handleSearch,
  resolveContextSearchSources,
} from "../../plugin/src/tools/context-search.js";
import { createEngramContextSearchTool } from "../../plugin/src/tools/engram-context-search.js";

let directory: string;

beforeEach(() => {
  engramBridge.activeTarget = null;
  directory = mkdtempSync(join(tmpdir(), "context-search-policy-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function seedMemorySource(): { projectA: string; projectB: string } {
  const projectA = createProject({ name: "Project A" }).id;
  const projectB = createProject({ name: "Project B" }).id;
  const now = new Date().toISOString();
  getDb()
    .prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at
    ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, 0, ?, ?)`)
    .run(
      "private-b",
      join(directory, "private-b", "workspace"),
      join(directory, "private-b", "memory"),
      JSON.stringify({
        audience: "internal",
        owners: [],
        agents: { "*": { r: false, w: false, s: false } },
      }),
      "private-b",
      "fold-private-b",
      now,
      now,
    );
  setProjectMemoryAccess({ projectId: projectB, memoryId: "private-b", linkPolicy: "use" });
  upsertSource({
    id: "fold:private-b",
    type: "fold",
    name: "Private B marker",
    config: { slug: "private-b", projectId: "fold-private-b" },
  });
  createManualFoldSource({
    id: "fold:ordinary",
    name: "Ordinary marker",
    endpointUrl: "https://fold-custom.invalid",
    foldProjectId: "11111111-1111-4111-8111-111111111111",
    config: { slug: "ordinary" },
  });
  upsertSource({
    id: "fold:discovered",
    type: "fold",
    name: "Discovered marker",
    config: {
      slug: "discovered",
      projectId: "22222222-2222-4222-8222-222222222222",
    },
  });
  return { projectA, projectB };
}

const noProviders = {
  fold: 0,
  fts5: 0,
  skills: 0,
  flows: 0,
  triggers: 0,
  tools: 0,
  forge_templates: 0,
  agents: 0,
};

function observePreparedSql(): string[] {
  const db = getDb();
  const preparedSql: string[] = [];
  const originalPrepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    preparedSql.push(sql);
    return originalPrepare(sql);
  });
  return preparedSql;
}

function expectOneResourceSnapshot(preparedSql: readonly string[]): void {
  expect(preparedSql.filter((sql) => /FROM memory_systems\b/i.test(sql))).toHaveLength(1);
  expect(
    preparedSql.filter((sql) => /SELECT id, foldProjectId FROM workspaces\b/i.test(sql)),
  ).toHaveLength(1);
}

describe("context_search project source policy", () => {
  it("rejects a wrong-project explicit source before any provider request", async () => {
    const { projectA } = seedMemorySource();
    const preparedSql = observePreparedSql();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const output = await handleSearch(
      "main",
      { query: "private marker", sources: ["fold:private-b"] },
      undefined,
      projectA,
    );

    expect(output).toContain("explicit sources are unavailable");
    expect(output).toContain("backing Memory Space is outside the current project");
    expect(fetchSpy).not.toHaveBeenCalled();
    expectOneResourceSnapshot(preparedSql);
  });

  it("uses one resource snapshot while running built-in providers without Fold context", async () => {
    const projectA = createProject({ name: "Built-ins only" }).id;
    // Complete the one-time legacy import before observing the steady-state
    // search path. The search itself should read each resource catalogue once,
    // with the same snapshot serving source policy and result provenance.
    listSources();
    const preparedSql = observePreparedSql();
    vi.stubEnv("FOLD_URL", "https://fold.invalid");
    vi.stubEnv("FOLD_TOKEN", "test-token");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("normal search must not synchronise Fold"));
    const output = await handleSearch(
      "main",
      { keywords: "local only", providers: noProviders },
      undefined,
      projectA,
    );

    expect(output).toContain("0 results");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(output).not.toContain("ACTION REQUIRED");
    expect(output).not.toContain("setup required");
    expectOneResourceSnapshot(preparedSql);
  });

  it("does not reveal a resource-backed source from another project in management output", async () => {
    const { projectA } = seedMemorySource();
    // Simulate a stale migrated direct edge. Resource classification must win.
    getEasyDb()
      .prepare(
        `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(projectA, "fold:private-b", 1, new Date().toISOString());
    const sessionKey = "agent:main:aa:context-project-a";
    setSessionProjectId(sessionKey, projectA);
    const tool = createContextSearchTool("main", undefined, sessionKey);

    const output = await tool.execute("call", { action: "sources" });

    expect(output).toContain("Ordinary marker");
    expect(output).toContain("1 visible");
    expect(output).toContain("0/8 connected");
    expect(output).not.toContain("Private B marker");
    expect(output).not.toContain("fold:private-b");
    expect(output).not.toContain("Discovered marker");
    expect(output).not.toContain("fold:discovered");

    await tool.execute("call", {
      action: "add_defaults",
      sourceIds: ["fold:ordinary"],
    });
    expect(getProjectSourceIds(projectA)).toEqual(["fold:ordinary"]);
  });

  it.each(["set_defaults", "add_defaults", "remove_defaults"] as const)(
    "rejects resource-derived sources from direct project Fold management through %s",
    async (action) => {
      const { projectA } = seedMemorySource();
      const sessionKey = "agent:main:aa:context-project-management";
      setSessionProjectId(sessionKey, projectA);
      const tool = createContextSearchTool("main", undefined, sessionKey);

      const output = await tool.execute("call", {
        action,
        sourceIds: ["fold:private-b"],
      });

      expect(output).toContain(
        "resource-derived sources are managed through project Memory Space/Workspace links",
      );
    },
  );

  it.each(["set_defaults", "add_defaults", "remove_defaults"] as const)(
    "rejects discovered non-custom source IDs through %s",
    async (action) => {
      const { projectA } = seedMemorySource();
      const sessionKey = "agent:main:aa:context-project-discovered";
      setSessionProjectId(sessionKey, projectA);
      const tool = createContextSearchTool("main", undefined, sessionKey);

      const output = await tool.execute("call", {
        action,
        sourceIds: ["fold:discovered"],
      });

      expect(output).toContain("not an explicitly added custom standalone Fold source");
      expect(getProjectSourceIds(projectA)).toEqual([]);
    },
  );

  it("keeps project-linked Memory Space sources in runtime search resolution", () => {
    const { projectB } = seedMemorySource();
    const sources = listSources();
    const resolution = resolveContextSearchSources(
      "main",
      sources,
      buildProjectContextSearchScope(projectB, "main"),
      { kind: "automatic" },
    );

    expect(resolution.allowedSourceIds).toContain("fold:private-b");
  });

  it("defaults Engram to its target and permits explicit search across Memory Spaces", async () => {
    const { projectA } = seedMemorySource();
    const now = new Date().toISOString();
    getDb()
      .prepare(`INSERT INTO memory_systems (
        slug, workspace_path, system_root, audience, purpose, categories, access_json,
        fold_project, fold_project_id, is_legacy_engram, created_at, updated_at
      ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, 0, ?, ?)`)
      .run(
        "target-a",
        join(directory, "target-a", "workspace"),
        join(directory, "target-a", "memory"),
        JSON.stringify({
          audience: "internal",
          owners: [],
          agents: { "*": { r: false, w: false, s: false } },
        }),
        "target-a",
        "fold-target-a",
        now,
        now,
      );
    setProjectMemoryAccess({ projectId: projectA, memoryId: "target-a", linkPolicy: "use" });
    upsertSource({
      id: "fold:target-a",
      type: "fold",
      name: "Target A marker",
      config: { slug: "target-a", projectId: "fold-target-a" },
    });

    const policy = buildEngramMemoryCallerPolicy("target-a");
    expect(policy).toMatchObject({
      targetSourceId: "fold:target-a",
      allowedSourceIds: expect.arrayContaining(["fold:target-a", "fold:private-b"]),
    });

    const sessionKey = "agent:engram:sleep:target-a:123456";
    setSessionProjectId(sessionKey, projectA);
    engramBridge.activeTarget = { slug: "target-a", sessionKey };
    const tool = createEngramContextSearchTool({ agentId: "engram", sessionKey });
    expect(tool.parameters).not.toHaveProperty("properties.sources");
    expect(tool.parameters).not.toHaveProperty("properties.providers");
    expect(tool.parameters).not.toHaveProperty("properties.action");
    const output = await tool.execute("call", {
      query: "cross-memory legal precedent",
      memory_space: "private-b",
    });

    expect(output).toContain("0 results");
    expect(output).not.toContain("explicit sources are unavailable");
    expect(output).not.toContain("outside the current project");
  });
});
