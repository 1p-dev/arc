import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../plugin/src/subagentRuntimeFallback.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({
    run: async () => ({}),
    close: async () => undefined,
  }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import {
  getProjectSourceIds,
  listSources,
  setProjectSources,
  upsertSource,
} from "../../plugin/src/context-sources.js";
import { closeDb, getDb, setDbPathForTests } from "../../plugin/src/db.js";
import {
  createProject,
  setSessionProjectId,
} from "../../plugin/src/projects.js";
import { setProjectMemoryAccess } from "../../plugin/src/memory-connections.js";
import {
  createContextSearchTool,
  handleSearch,
} from "../../plugin/src/tools/context-search.js";

let directory: string;

beforeEach(() => {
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
  upsertSource({
    id: "fold:ordinary",
    type: "fold",
    name: "Ordinary marker",
    config: { slug: "ordinary", projectId: "fold-ordinary" },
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
    setProjectSources(projectA, ["fold:private-b"]);
    const sessionKey = "agent:main:aa:context-project-a";
    setSessionProjectId(sessionKey, projectA);
    const tool = createContextSearchTool("main", undefined, sessionKey);

    const output = await tool.execute("call", { action: "sources" });

    expect(output).toContain("Ordinary marker");
    expect(output).toContain("0/8 connected");
    expect(output).not.toContain("Private B marker");
    expect(output).not.toContain("fold:private-b");

    await tool.execute("call", {
      action: "add_defaults",
      sourceIds: ["fold:ordinary"],
    });
    expect(getProjectSourceIds(projectA)).toEqual(["fold:ordinary"]);
  });

  it("rejects resource-derived sources from direct project Fold management", async () => {
    const { projectA } = seedMemorySource();
    const sessionKey = "agent:main:aa:context-project-management";
    setSessionProjectId(sessionKey, projectA);
    const tool = createContextSearchTool("main", undefined, sessionKey);

    const output = await tool.execute("call", {
      action: "set_defaults",
      sourceIds: ["fold:private-b"],
    });

    expect(output).toContain("resource-derived sources are managed through project Memory Space/Workspace links");
  });
});
