import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
import { upsertFoldSource } from "../../runtime/src/context-sources/store.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  getContextSourceResourceBindings,
  listSources,
  setProjectSources,
  upsertSource,
} from "../../runtime/src/context-sources/service.js";
import { createProject, listLinksForProject, setProjectLink } from "player-one/plugin-sdk/projects";
import { setProjectMemoryAccess } from "../../runtime/src/memory-space-registry/attach.js";
import { buildContextSearchResourceScope } from "../../runtime/src/search/context-search-scope.js";

/** The Memory Space sources this agent's access lets it search, as the snapshot the resolver reads classifies them. */
function searchableMemorySources(agentId: string, projectId?: string): string[] {
  return getContextSourceResourceBindings(agentId, buildContextSearchResourceScope(projectId, agentId))
    .memories.filter((binding) => binding.searchAccess)
    .map((binding) => binding.sourceId);
}

/** A Memory Space's registry id, its memory_id: the id its links and the search scope name it by. */
function memoryIdOf(slug: string): string {
  return (getDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = ?").get(slug) as { memory_id: string })
    .memory_id;
}
import {
  buildProjectContextSearchScope,
  resolveContextSearchSources,
} from "../../runtime/src/search/context-search.js";
import { resolveEffectiveContextSources } from "../../runtime/src/knowledge/context-source-resolver.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-memory-sources-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("project-aware memory source fan-out", () => {
  it("uses project Memory policy without named ACL rows", () => {
    const one = createProject({ name: "Memory one" });
    const two = createProject({ name: "Memory two" });
    const db = getDb();
    const now = new Date().toISOString();
    listSources();
    const insert = db.prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at
    ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, 0, ?, ?)`);
    for (const [slug, foldId] of [
      ["memory-one", "fold-one"],
      ["memory-two", "fold-two"],
    ] as const) {
      insert.run(
        slug,
        join(directory, slug, "workspace"),
        join(directory, slug, "memory"),
        JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: false, w: false, s: false } } }),
        slug,
        foldId,
        now,
        now,
      );
      upsertFoldSource({
        id: `fold:${slug}`,
        name: slug,
        config: { slug },
        foldProjectId: foldId,
      });
    }
    setProjectMemoryAccess({ projectId: one.id, memoryId: "memory-one", linkPolicy: "use" });
    setProjectMemoryAccess({ projectId: two.id, memoryId: "memory-two", linkPolicy: "use" });

    expect(searchableMemorySources("main")).toEqual([]);
    expect(searchableMemorySources("main", one.id)).toEqual(["fold:memory-one"]);
    expect(searchableMemorySources("main", two.id)).toEqual(["fold:memory-two"]);

    // The public API rejects derived sources. Simulate a stale persisted edge
    // directly to prove resource classification still wins at resolution time.
    expect(() => setProjectSources(one.id, ["fold:memory-two"])).toThrow(
      "fold_source_not_manual",
    );
    getPlayerOneDb()
      .prepare(
        `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
         VALUES (?, ?, 0, ?)`,
      )
      .run(one.id, "fold:memory-two", now);
    const sources = listSources();
    const bindings = getContextSourceResourceBindings(
      "main",
      {
        memoryRelations: new Map([[memoryIdOf("memory-one"), "direct"]]),
        memoryPolicies: new Map([[memoryIdOf("memory-one"), {
          projectLinked: true,
          projectWrite: false,
          global: false,
          globalWrite: false,
        }]]),
        workspaceRelations: new Map(),
      },
      sources,
    );
    const resolution = resolveEffectiveContextSources({
      sources,
      projectScope: {
        projectId: one.id,
        projectSources: [{ sourceId: "fold:memory-two", relation: "direct" }],
      },
      memoryBindings: bindings.memories,
      workspaceBindings: bindings.workspaces,
      selection: { kind: "automatic" },
    });
    expect(resolution.allowedSourceIds).toEqual(["fold:memory-one"]);
    expect(resolution.rejected).toEqual([
      {
        sourceId: "fold:memory-two",
        reason: "memory_not_in_project",
        projectRelations: [],
      },
    ]);
  });

  it("derives a Fold source from a Workspace linked through the central project scope", () => {
    const project = createProject({ name: "Workspace context" });
    const now = new Date().toISOString();
    getDb()
      .prepare(`INSERT INTO workspaces (
        id, slug, name, description, localPath, isDefault, createdAt, updatedAt,
        foldProjectId
      ) VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?)`)
      .run(
        "workspace-a",
        "workspace-a",
        "Workspace A",
        join(directory, "workspace-a"),
        now,
        now,
        "fold-workspace-a",
      );
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "workspace-a",
      access: "use",
    });
    listSources();
    upsertFoldSource({
      id: "fold:workspace-a",
      name: "Workspace A",
      config: { slug: "workspace-a" },
      foldProjectId: "fold-workspace-a",
    });

    const sources = listSources();
    const bindings = getContextSourceResourceBindings(
      "main",
      {
        memoryRelations: new Map(),
        workspaceRelations: new Map([["workspace-a", "direct"]]),
        workspaceConnections: new Map([["workspace-a", {
          access: "use",
          projectIds: [project.id],
          global: false,
        }]]),
      },
      sources,
    );
    const resolution = resolveEffectiveContextSources({
      sources,
      projectScope: { projectId: project.id, projectSources: [] },
      memoryBindings: bindings.memories,
      workspaceBindings: bindings.workspaces,
      selection: { kind: "automatic" },
    });

    expect(resolution.allowedSourceIds).toEqual(["fold:workspace-a"]);
    expect(resolution.provenance["fold:workspace-a"]).toEqual({
      via: "workspace",
      projectRelation: "direct",
    });
  });

  it("keeps the caller's primary Memory and canonical Workspace across projects without links", () => {
    const project = createProject({ name: "Owner resources" });
    const now = new Date().toISOString();
    getDb()
      .prepare(`INSERT INTO memory_systems (
        slug, workspace_path, system_root, audience, purpose, categories, access_json,
        fold_project, fold_project_id, is_legacy_engram, created_at, updated_at,
        space_kind, owner_agent_id
      ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, 0, ?, ?, 'agent', 'main')`)
      .run(
        "main-primary",
        join(directory, "main-workspace"),
        join(directory, "main-workspace", "memory"),
        JSON.stringify({
          audience: "internal",
          owners: ["main"],
          agents: { "*": { r: false, w: false, s: false } },
        }),
        "main-primary",
        "fold-main-primary",
        now,
        now,
      );
    getDb()
      .prepare(`INSERT INTO workspaces (
        id, slug, name, description, localPath, isDefault, createdAt, updatedAt,
        foldProjectId, agentId, kind
      ) VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, 'main', 'agent')`)
      .run(
        "main-workspace",
        "main-workspace",
        "Main Workspace",
        join(directory, "main-workspace"),
        now,
        now,
        "fold-main-workspace",
      );
    upsertSource({
      id: "fold:main-primary",
      type: "fold",
      name: "Main primary",
      config: { projectId: "fold-main-primary" },
    });
    upsertSource({
      id: "fold:main-workspace",
      type: "fold",
      name: "Main workspace",
      config: { projectId: "fold-main-workspace" },
    });

    expect(listLinksForProject(project.id, "memory")).toEqual([]);
    expect(listLinksForProject(project.id, "workspace")).toEqual([]);
    const sources = listSources();
    const scope = buildProjectContextSearchScope(project.id, "main");
    const resolution = resolveContextSearchSources(
      "main",
      sources,
      scope,
      { kind: "automatic" },
    );
    expect(resolution.allowedSourceIds).toEqual([
      "fold:main-primary",
      "fold:main-workspace",
    ]);
  });

  it("threads a parent's Memory and Workspace into the child's source provenance with depth", () => {
    const parent = createProject({ name: "Context parent" });
    const child = createProject({ name: "Context child", parentId: parent.id });
    const now = new Date().toISOString();
    const memoryFoldProjectId = "33333333-3333-4333-8333-333333333333";
    const workspaceFoldProjectId = "44444444-4444-4444-8444-444444444444";
    getDb()
      .prepare(`INSERT INTO memory_systems (
        slug, workspace_path, system_root, audience, purpose, categories, access_json,
        fold_project, fold_project_id, is_legacy_engram, created_at, updated_at
      ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, 0, ?, ?)`)
      .run(
        "inherited-memory",
        join(directory, "inherited-memory", "workspace"),
        join(directory, "inherited-memory", "memory"),
        JSON.stringify({
          audience: "internal",
          owners: [],
          agents: { "*": { r: false, w: false, s: false } },
        }),
        "inherited-memory",
        memoryFoldProjectId,
        now,
        now,
      );
    getDb()
      .prepare(`INSERT INTO workspaces (
        id, slug, name, description, localPath, isDefault, createdAt, updatedAt,
        foldProjectId, kind
      ) VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, 'workspace')`)
      .run(
        "inherited-workspace",
        "inherited-workspace",
        "Inherited Workspace",
        join(directory, "inherited-workspace"),
        now,
        now,
        workspaceFoldProjectId,
      );
    setProjectMemoryAccess({
      projectId: parent.id,
      memoryId: "inherited-memory",
      linkPolicy: "manage",
    });
    setProjectLink({
      projectId: parent.id,
      entityType: "workspace",
      entityId: "inherited-workspace",
      access: "manage",
    });
    listSources();
    upsertFoldSource({
      id: "fold:inherited-memory",
      name: "Inherited memory",
      config: { slug: "inherited-memory" },
      foldProjectId: memoryFoldProjectId,
    });
    upsertFoldSource({
      id: "fold:inherited-workspace",
      name: "Inherited workspace",
      config: { slug: "inherited-workspace" },
      foldProjectId: workspaceFoldProjectId,
    });

    const scope = buildProjectContextSearchScope(child.id, "main");
    expect(scope.memoryRelations.get(memoryIdOf("inherited-memory"))).toBe("inherited");
    expect(scope.memoryPolicies.get(memoryIdOf("inherited-memory"))).toMatchObject({
      projectLinked: true,
      projectWrite: true,
      inheritedFrom: { projectId: parent.id, projectName: "Context parent", depth: 1 },
    });
    expect(scope.memoryInheritedDepths.get(memoryIdOf("inherited-memory"))).toBe(1);
    expect(scope.workspaceRelations.get("inherited-workspace")).toBe("inherited");
    expect(scope.workspaceInheritedDepths.get("inherited-workspace")).toBe(1);
    // Direct-only: the parent's link reaches the child as `inherited`, never
    // as a project the Workspace is linked to.
    expect(scope.workspaceConnections.get("inherited-workspace")).toMatchObject({
      access: "manage",
      projectIds: [],
      inherited: { access: "manage", fromProjectId: parent.id, depth: 1 },
    });

    const resolution = resolveContextSearchSources(
      "main",
      listSources(),
      scope,
      { kind: "automatic" },
    );
    expect(resolution.allowedSourceIds).toEqual([
      "fold:inherited-memory",
      "fold:inherited-workspace",
    ]);
    expect(resolution.provenance["fold:inherited-memory"]?.projectRelation).toBe("inherited");
    expect(resolution.provenance["fold:inherited-workspace"]?.projectRelation).toBe("inherited");
  });
});
