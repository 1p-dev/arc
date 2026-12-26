import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const contextSourceMocks = vi.hoisted(() => ({
  getClientForSource: vi.fn(),
  searchTools: vi.fn(),
}));

vi.mock("../../runtime/src/context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/context-sources/service.js")>()),
  getClientForSource: contextSourceMocks.getClientForSource,
}));

vi.mock("../../runtime/src/agents/tools/registry/catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/registry/catalog.js")>()),
  searchTools: contextSourceMocks.searchTools,
}));

vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({
    run: async () => ({}),
    close: async () => undefined,
  }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import {
  closePlayerOneDb,
  getPlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import { createManualFoldSource } from "../../runtime/src/plugin-sdk/context-sources.js";
import {
  getProjectDirectSourceIds,
  listSources,
  setProjectSources,
  upsertSource,
} from "../../runtime/src/context-sources/service.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createProject, setSessionProjectId } from "player-one/plugin-sdk/projects";
import { setProjectMemoryAccess } from "../../runtime/src/memory-space-registry/attach.js";
import {
  buildContextSearchResourceScope,
  buildProjectContextSearchScope,
  createContextSearchTool,
  handleSearch,
  handleSearchWithHits,
  resolveContextSearchSources,
} from "../../runtime/src/search/context-search.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-search-policy-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  contextSourceMocks.getClientForSource.mockReset().mockResolvedValue(null);
  contextSourceMocks.searchTools.mockReset().mockReturnValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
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

function seedLabelledMemorySource(): { projectId: string; indexedRoot: string } {
  const projectId = createProject({ name: "Memory labels" }).id;
  const systemRoot = join(directory, "main-memory");
  const indexedRoot = join(systemRoot, "memory");
  mkdirSync(join(indexedRoot, "inbox"), { recursive: true });
  const now = new Date().toISOString();
  getDb()
    .prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at
    ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, 0, ?, ?)`)
    .run(
      "engram",
      join(directory, "main-workspace"),
      systemRoot,
      JSON.stringify({
        audience: "internal",
        owners: [],
        agents: { "*": { r: false, w: false, s: false } },
      }),
      "mai",
      "fold-mai",
      now,
      now,
    );
  setProjectMemoryAccess({ projectId, memoryId: "engram", linkPolicy: "use" });
  upsertSource({
    id: "fold:mai",
    type: "fold",
    name: "Main memory corpus",
    config: {
      slug: "mai",
      projectId: "fold-mai",
      rootPath: "/fold-container/main-memory",
    },
  });
  return { projectId, indexedRoot };
}

/** Writes the notes a case's hits name: a search leaves out a hit whose note is not in the Space's folder. */
function writeNotes(indexedRoot: string, paths: readonly string[]): void {
  for (const path of paths) {
    const file = join(indexedRoot, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "note\n");
  }
}

/** A project indexed on the instance's OWN Fold: discovered by the catalogue
 *  sync, so it carries the instance endpoint and its token var, and bound to no
 *  Memory Space and no Workspace. The trigger chat's `test-p-map`. */
function seedInstanceCatalogueProject(): string {
  vi.stubEnv("FOLD_URL", "https://fold.instance.test");
  const projectId = createProject({ name: "Instance catalogue" }).id;
  upsertSource({
    id: "fold:test-p-map",
    type: "fold",
    name: "test-p-map index",
    config: {
      slug: "test-p-map",
      projectId: "44444444-4444-4444-8444-444444444444",
      url: "https://fold.instance.test",
      tokenVar: "FOLD_TOKEN",
    },
  });
  return projectId;
}

/** A Memory Space whose Fold project sits on the instance's own endpoint: the
 *  same endpoint as the row above, so the only thing separating them is the
 *  Space. Ownership beats membership, so this one must stay the Space's
 *  (issue #688) and never become an ordinary connectable source. */
function seedInstanceMemorySpaceProject(): { projectId: string; spaceProjectId: string } {
  const projectId = seedInstanceCatalogueProject();
  const spaceProjectId = createProject({ name: "Space owner" }).id;
  const now = new Date().toISOString();
  getDb()
    .prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at
    ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, 0, ?, ?)`)
    .run(
      "handbook",
      join(directory, "handbook", "workspace"),
      join(directory, "handbook", "memory"),
      JSON.stringify({
        audience: "internal",
        owners: [],
        agents: { "*": { r: false, w: false, s: false } },
      }),
      "handbook",
      "55555555-5555-4555-8555-555555555555",
      now,
      now,
    );
  setProjectMemoryAccess({ projectId: spaceProjectId, memoryId: "handbook", linkPolicy: "use" });
  upsertSource({
    id: "fold:handbook",
    type: "fold",
    name: "Handbook index",
    config: {
      slug: "handbook",
      projectId: "55555555-5555-4555-8555-555555555555",
      url: "https://fold.instance.test",
      tokenVar: "FOLD_TOKEN",
    },
  });
  return { projectId, spaceProjectId };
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
  it("labels Memory Space Fold hits and emits their root once across all queries", async () => {
    const { projectId, indexedRoot } = seedLabelledMemorySource();
    writeNotes(indexedRoot, ["knowledge/local-one/overview.md"]);
    const longSummary = "A".repeat(300);
    const truncatedFoldSnippet = "B".repeat(200);
    contextSourceMocks.getClientForSource.mockResolvedValue({
      search: vi.fn().mockResolvedValue({
        query: "local overview",
        results: [
          {
            id: "memory-hit",
            title: "Local overview",
            content: longSummary,
            snippet: truncatedFoldSnippet,
            score: 0.82,
            strength: 1,
            combined_score: 0.82,
            metadata: { file_path: "knowledge/local-one/overview.md" },
            created_at: new Date().toISOString(),
            line_start: 1,
            line_end: 52,
          },
        ],
      }),
    });

    const result = await handleSearchWithHits(
      "main",
      {
        query: "local overview",
        query2: "overview details",
        providers: { ...noProviders, fold: 3 },
      },
      undefined,
      projectId,
    );

    expect(result.text).toContain(
      "[fold:mai memory-space:engram]\n- q1:0.82 q2:0.82 | knowledge/local-one/overview.md:1-52",
    );
    expect(result.text.match(/^\[fold:mai memory-space:engram\]$/gm)).toHaveLength(1);
    expect(result.text).toContain(longSummary);
    expect(result.text).not.toContain(truncatedFoldSnippet);
    expect(result.text).toContain("Roots (Fold file paths above are relative):");
    expect(result.text).toContain(`  [fold:mai memory-space:engram] ${indexedRoot}`);
    expect(result.text.split(indexedRoot)).toHaveLength(2);
    expect(result.hits[0]).toMatchObject({
      provider: "fold:mai",
      file_path: "knowledge/local-one/overview.md",
      line_start: 1,
      line_end: 52,
      angles: [0, 1],
      snippet: longSummary,
    });
  });

  it("drops weak Fold-only hits when strong rows fill the merged Fold cap", async () => {
    const { projectId, indexedRoot } = seedLabelledMemorySource();
    writeNotes(
      indexedRoot,
      ["first", "second"].flatMap((prefix) =>
        Array.from({ length: 6 }, (_, index) => `knowledge/${prefix}-${index}.md`),
      ),
    );
    contextSourceMocks.getClientForSource.mockResolvedValue({
      search: vi.fn().mockImplementation((_project: string, params: { query: string }) => {
        const prefix = params.query.includes("first") ? "first" : "second";
        return Promise.resolve({
          query: params.query,
          results: Array.from({ length: 6 }, (_, index) => ({
            id: `${prefix}-${index}`,
            title: `${prefix} ${index}`,
            content: `${prefix} result ${index}`,
            snippet: `${prefix} result ${index}`,
            score: index === 5 ? 0.69 : 0.80,
            strength: 1,
            combined_score: index === 5 ? 0.69 : 0.80,
            metadata: { file_path: `knowledge/${prefix}-${index}.md` },
            created_at: new Date().toISOString(),
          })),
        });
      }),
    });

    const result = await handleSearchWithHits(
      "main",
      {
        query: "first angle",
        query2: "second angle",
        providers: { ...noProviders, fold: 10 },
      },
      undefined,
      projectId,
    );

    // Fold rows cap at FOLD_FINAL_CAP (6) on the merged result since 2026-09-16,
    // whatever the caller asked for; the two 0.69 rows fall outside it.
    expect(result.text).toContain("2 queries | 6 results");
    expect(result.text).not.toContain("knowledge/first-5.md");
    expect(result.text).not.toContain("knowledge/second-5.md");
    expect(result.hits).toHaveLength(6);
    expect(result.text.match(/^Roots \(Fold file paths above are relative\):$/gm)).toHaveLength(1);
  });

  it("does not trigger Fold score filtering from non-Fold result volume", async () => {
    const { projectId, indexedRoot } = seedLabelledMemorySource();
    writeNotes(indexedRoot, ["knowledge/low-fold.md"]);
    contextSourceMocks.getClientForSource.mockResolvedValue({
      search: vi.fn().mockResolvedValue({
        query: "mixed results",
        results: [
          {
            id: "low-fold-hit",
            title: "Low Fold hit",
            content: "Low Fold hit",
            snippet: "Low Fold hit",
            score: 0.69,
            strength: 1,
            combined_score: 0.69,
            metadata: { file_path: "knowledge/low-fold.md" },
            created_at: new Date().toISOString(),
          },
        ],
      }),
    });
    contextSourceMocks.searchTools.mockReturnValue(
      Array.from({ length: 10 }, (_, index) => ({
        name: `tool-${index}`,
        source: "plugin",
        description: `Tool result ${index}`,
      })),
    );

    const result = await handleSearchWithHits(
      "main",
      {
        query: "mixed results",
        limit: 20,
        providers: { ...noProviders, fold: 3, tools: 10 },
      },
      undefined,
      projectId,
    );

    expect(result.text).toContain("11 results");
    expect(result.text).toContain("knowledge/low-fold.md");
    expect(result.hits).toHaveLength(11);
  });

  it("caps below-0.70 Fold fallback rows at five even in a sparse search", async () => {
    const { projectId, indexedRoot } = seedLabelledMemorySource();
    writeNotes(
      indexedRoot,
      Array.from({ length: 6 }, (_, index) => `knowledge/weak-${index}.md`),
    );
    contextSourceMocks.getClientForSource.mockResolvedValue({
      search: vi.fn().mockResolvedValue({
        query: "weak recall",
        results: Array.from({ length: 6 }, (_, index) => ({
          id: `weak-${index}`,
          title: `Weak ${index}`,
          content: `Weak result ${index}`,
          snippet: `Weak result ${index}`,
          score: 0.60 + index * 0.01,
          strength: 1,
          combined_score: 0.60 + index * 0.01,
          metadata: { file_path: `knowledge/weak-${index}.md` },
          created_at: new Date().toISOString(),
        })),
      }),
    });

    const result = await handleSearchWithHits(
      "main",
      {
        query: "weak recall",
        limit: 20,
        providers: { ...noProviders, fold: 10 },
      },
      undefined,
      projectId,
    );

    expect(result.text).toContain("5 results");
    expect(result.text).not.toContain("knowledge/weak-0.md");
    expect(result.hits).toHaveLength(5);
  });

  it("ignores a wrong-project explicit source, saying why, and never asks its Fold project", async () => {
    const { projectA } = seedMemorySource();
    const preparedSql = observePreparedSql();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const output = await handleSearch(
      "main",
      { query: "private marker", sources: ["fold:private-b"] },
      undefined,
      projectA,
    );

    // Regression guard for the 2026-08-16 shakedown finding: the note must
    // name both Projects and a route, not the flat "outside the current
    // project" that sent an investigation chasing a broken recall path.
    // Operator ruling (#868 batch): the source is ignored, not fatal, and the
    // search runs on the chat's own sources; access is never widened.
    expect(output.split("\n")[0]).toMatch(/^Not searchable from this chat: fold:private-b \(/);
    expect(output).toContain("backing Memory Space 'private-b' belongs to project \"Project B\"");
    expect(output).toContain("this chat is in project \"Project A\"");
    expect(output).toContain("project_current");
    expect(output).not.toContain("explicit sources are unavailable");
    expect(JSON.stringify(fetchSpy.mock.calls)).not.toContain("fold-private-b");
    expectOneResourceSnapshot(preparedSql);
  });

  it("names the connected Projects when an ordinary source from another project is pinned, and ignores it", async () => {
    // Regression guard for the 2026-08-23 mai finding: the operator selected
    // manual-fold source "Player One (G1 code)", which IS connected -- to three
    // Projects the agent belongs to (Home, Player One, Mai development testing) --
    // from a chat that had fallen open to Default Project with no
    // session_projects row. The flat "not connected to the current project"
    // named neither the owning Projects nor a route, and the agent recorded a
    // false "platform bug" memory. Sibling of the Memory Space case above.
    const { projectA, projectB } = seedMemorySource();
    // fold:ordinary is a registered manual source; connect it to Project B only.
    getPlayerOneDb()
      .prepare(
        `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(projectB, "fold:ordinary", 1, new Date().toISOString());
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const output = await handleSearch(
      "main",
      { query: "anything", sources: ["fold:ordinary"] },
      undefined,
      projectA,
    );

    expect(output.split("\n")[0]).toMatch(/^Not searchable from this chat: fold:ordinary \(/);
    expect(output).toContain('source "Ordinary marker" is connected to project "Project B"');
    expect(output).toContain('this chat is in project "Project A"');
    expect(output).toContain("project_current");
    // The flat text is what left the agent guessing; it must be gone.
    expect(output).not.toContain("ordinary source is not connected to the current project");
    expect(JSON.stringify(fetchSpy.mock.calls)).not.toContain("11111111-1111-4111-8111-111111111111");
    expect(JSON.stringify(fetchSpy.mock.calls)).not.toContain("fold-custom.invalid");
  });

  it("accepts an explicit Memory Space source from inside its own project", async () => {
    // Regression guard, verified live on mai 2026-08-16 (passes pre-fix): a
    // Memory Space created in a Project IS recallable from a chat in that same
    // Project. The shakedown run's recall failure was caller-project
    // divergence, not a broken recall path -- this pins the working half.
    const { projectB } = seedMemorySource();
    contextSourceMocks.getClientForSource.mockResolvedValue({
      search: vi.fn().mockResolvedValue({
        query: "private marker",
        results: [
          {
            id: "private-hit",
            title: "Private fact",
            content: "the private marker fact",
            snippet: "the private marker fact",
            score: 0.8,
            strength: 1,
            combined_score: 0.8,
            metadata: { file_path: "inbox/fact.md" },
            created_at: new Date().toISOString(),
          },
        ],
      }),
    });

    const output = await handleSearch(
      "main",
      {
        query: "private marker",
        sources: ["fold:private-b"],
        providers: { ...noProviders, fold: 3 },
      },
      undefined,
      projectB,
    );

    expect(output).not.toContain("explicit sources are unavailable");
    expect(output).toContain("inbox/fact.md");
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
    getPlayerOneDb()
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
    expect(getProjectDirectSourceIds(projectA)).toEqual(["fold:ordinary"]);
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
      expect(getProjectDirectSourceIds(projectA)).toEqual([]);
    },
  );

  /**
   * The instance's own Fold projects.
   *
   * `syncSources` discovers every project on every endpoint the instance
   * registers and writes it as a `fold:<slug>` row carrying that endpoint's URL
   * and token var, so the credential is already resolvable. The management view
   * lists it as on this instance and not connected, and the ordinary connect
   * verbs take it -- while a row on a Fold this instance does not register
   * stays out, which the `fold:discovered` cases above are the control for.
   */
  it("lists a project on the instance's own Fold as on this instance, not connected", async () => {
    const projectId = seedInstanceCatalogueProject();
    const sessionKey = "agent:main:aa:context-instance-catalogue";
    setSessionProjectId(sessionKey, projectId);
    const tool = createContextSearchTool("main", undefined, sessionKey);

    const output = await tool.execute("call", { action: "sources" });

    expect(output).toContain("1 visible");
    expect(output).toContain("0/8 connected");
    // Not connected, so this chat cannot search it yet: the row says so
    // rather than read as usable (operator ruling, #868 batch).
    expect(output).toContain("  fold:test-p-map  | test-p-map index  (on this instance) (not searched from this chat)");
    expect(output).not.toContain("* fold:test-p-map");
  });

  it.each(["set_defaults", "add_defaults"] as const)(
    "connects a project on the instance's own Fold through %s",
    async (action) => {
      const projectId = seedInstanceCatalogueProject();
      const sessionKey = "agent:main:aa:context-instance-connect";
      setSessionProjectId(sessionKey, projectId);
      const tool = createContextSearchTool("main", undefined, sessionKey);

      const output = await tool.execute("call", { action, sourceIds: ["fold:test-p-map"] });

      expect(getProjectDirectSourceIds(projectId)).toEqual(["fold:test-p-map"]);
      expect(output).toContain("* fold:test-p-map  | test-p-map index  (on this instance)");
    },
  );

  it("searches a connected instance project and reaches it through the project connection", async () => {
    const projectId = seedInstanceCatalogueProject();
    setProjectSources(projectId, ["fold:test-p-map"]);

    const resolution = resolveContextSearchSources(
      "main",
      listSources(),
      buildProjectContextSearchScope(projectId, "main"),
      { kind: "automatic" },
    );

    expect(resolution.allowedSourceIds).toEqual(["fold:test-p-map"]);
    expect(resolution.provenance["fold:test-p-map"]?.via).toBe("project_connection");
  });

  it("keeps a Memory Space's Fold project on the same endpoint under the Space's rules", async () => {
    const { projectId, spaceProjectId } = seedInstanceMemorySpaceProject();
    const sessionKey = "agent:main:aa:context-instance-space";
    setSessionProjectId(sessionKey, projectId);
    const tool = createContextSearchTool("main", undefined, sessionKey);

    // Being on this instance does not turn a Space's index into an ordinary
    // source: management neither lists it nor lets it be connected by hand.
    const listing = await tool.execute("call", { action: "sources" });
    expect(listing).toContain("1 visible");
    expect(listing).not.toContain("fold:handbook");

    const refusal = await tool.execute("call", {
      action: "add_defaults",
      sourceIds: ["fold:handbook"],
    });
    expect(refusal).toContain(
      "resource-derived sources are managed through project Memory Space/Workspace links",
    );
    expect(getProjectDirectSourceIds(projectId)).toEqual([]);

    // And the Space's own project still reaches it, through the Space.
    const spaceResolution = resolveContextSearchSources(
      "main",
      listSources(),
      buildProjectContextSearchScope(spaceProjectId, "main"),
      { kind: "automatic" },
    );
    expect(spaceResolution.allowedSourceIds).toContain("fold:handbook");
    expect(spaceResolution.provenance["fold:handbook"]?.via).toBe("memory");
  });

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

  /**
   * Chunk 20 pin, 2026-08-30: the resource scope is always available, with or
   * without a project, and the no-project shape is what every sessionless
   * caller gets. Project-only edges must fail closed there while global ones
   * still resolve -- the property that keeps a project's private Memory Space
   * out of a search that carries no project at all.
   */
  it("resolves global context without a project and fails project-only edges closed", () => {
    const { projectB } = seedMemorySource();

    const withProject = buildContextSearchResourceScope(projectB, "main");
    // By the space's registry id, its memory_id, the id its links name it by.
    const privateB = (getDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = 'private-b'").get() as {
      memory_id: string;
    }).memory_id;
    expect(withProject.memoryRelations?.get(privateB)).toBe("direct");

    const withoutProject = buildContextSearchResourceScope(undefined, "main");
    // No project means no project relation for anything, including a Memory
    // Space that is linked to one.
    expect(withoutProject.memoryRelations?.size ?? 0).toBe(0);
    expect(withoutProject.workspaceRelations?.size ?? 0).toBe(0);

    const sources = listSources();
    const resolution = resolveContextSearchSources("main", sources, undefined, {
      kind: "automatic",
    });
    expect(resolution.allowedSourceIds).not.toContain("fold:private-b");
  });

});
