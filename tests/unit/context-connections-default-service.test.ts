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
import { upsertFoldSource } from "../../easyclaw/src/context-sources/store.js";
import { getContextConnectionsService } from "../../plugin/src/context-connections/default-service.js";
import { listSources } from "../../plugin/src/context-sources.js";
import { closeDb, getDb, setDbPathForTests } from "../../plugin/src/db.js";
import { setGlobalMemoryAccess, setProjectMemoryAccess } from "../../plugin/src/memory-connections.js";
import { createProject, setGlobalLink, setProjectLink } from "../../plugin/src/projects.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-connections-default-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("context connections default adapter", () => {
  it("preserves direct project edges beside independent global policy", async () => {
    const project = createProject({ name: "Mixed policy" });
    const now = new Date().toISOString();
    const memoryFoldProjectId = "11111111-1111-4111-8111-111111111111";
    const workspaceFoldProjectId = "22222222-2222-4222-8222-222222222222";
    getDb().prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at,
      space_kind, owner_agent_id
    ) VALUES ('mixed-memory', ?, ?, 'internal', NULL, '[]', ?, 'mixed-memory', ?, 0, ?, ?, 'shared', NULL)`)
      .run(
        directory,
        join(directory, "mixed-memory"),
        JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: false, w: false, s: false } } }),
        memoryFoldProjectId,
        now,
        now,
      );
    getDb().prepare(`INSERT INTO workspaces (
      id, slug, name, description, localPath, isDefault, createdAt, updatedAt,
      kind, foldProjectId
    ) VALUES ('mixed-workspace', 'mixed-workspace', 'Mixed Workspace', NULL, ?, 0, ?, ?, 'workspace', ?)`)
      .run(join(directory, "mixed-workspace"), now, now, workspaceFoldProjectId);
    getDb().prepare(`INSERT INTO workspaces (
      id, slug, name, description, localPath, isDefault, createdAt, updatedAt,
      kind, foldProjectId
    ) VALUES ('plain-workspace', 'plain-workspace', 'Plain Workspace', NULL, ?, 0, ?, ?, 'workspace', NULL)`)
      .run(join(directory, "plain-workspace"), now, now);
    getDb().prepare(`INSERT INTO workspaces (
      id, slug, name, description, localPath, isDefault, createdAt, updatedAt,
      kind, foldProjectId
    ) VALUES ('memory-container', 'memory-container', 'Memory Container', NULL, ?, 0, ?, ?, 'workspace', NULL)`)
      .run(directory, now, now);
    getDb().prepare(`INSERT INTO workspaces (
      id, slug, name, description, localPath, isDefault, createdAt, updatedAt,
      kind, agentId, foldProjectId
    ) VALUES ('agent-workspace', 'agent-workspace', 'Agent Workspace', NULL, ?, 0, ?, ?, 'agent', 'main', NULL)`)
      .run(join(directory, "agent-workspace"), now, now);
    listSources();
    upsertFoldSource({
      id: "fold:mixed-memory",
      name: "Mixed memory source",
      config: { slug: "mixed-memory" },
      foldProjectId: memoryFoldProjectId,
    });
    upsertFoldSource({
      id: "fold:mixed-workspace",
      name: "Mixed workspace source",
      config: { slug: "mixed-workspace" },
      foldProjectId: workspaceFoldProjectId,
    });

    setProjectMemoryAccess({ projectId: project.id, memoryId: "mixed-memory", linkPolicy: "use" });
    setGlobalMemoryAccess({
      memoryId: "mixed-memory",
      enabled: true,
      linkPolicy: "manage",
      confirmGlobalWrite: true,
    });
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "mixed-workspace",
      access: "use",
    });
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "plain-workspace",
      access: "manage",
    });
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "memory-container",
      access: "use",
    });
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "agent-workspace",
      access: "use",
    });
    setGlobalLink({ entityType: "workspace", entityId: "mixed-workspace", access: "use" });

    const service = await getContextConnectionsService();
    const memoryBefore = await service.inspect({
      project: project.id,
      kind: "memory_spaces",
      membership: "linked",
      agentId: "main",
    }, { actor: "test" });
    expect(memoryBefore.items).toContainEqual(expect.objectContaining({
      id: "mixed-memory",
      membership: "direct",
      membershipMutable: true,
      linkPolicy: "use",
      globalLinkPolicy: "manage",
      global: true,
      binding: "bound",
      access: expect.objectContaining({ via: "project", write: true }),
    }));
    const workspaceBefore = await service.inspect({
      project: project.id,
      kind: "workspaces",
      membership: "linked",
    }, { actor: "test" });
    expect(workspaceBefore.items).toContainEqual(expect.objectContaining({
      id: "mixed-workspace",
      membership: "direct",
      membershipMutable: true,
      linkPolicy: "use",
      globalLinkPolicy: "use",
      global: true,
      binding: "bound",
    }));
    expect(workspaceBefore.items).toContainEqual(expect.objectContaining({
      id: "plain-workspace",
      membership: "direct",
      membershipMutable: true,
      linkPolicy: "manage",
      binding: "not_attached",
    }));
    expect(workspaceBefore.items.map((item) => item.id)).not.toEqual(
      expect.arrayContaining(["agent-workspace", "memory-container"]),
    );

    await expect(service.bulkUpdate({
      project: project.id,
      workspaceIds: ["memory-container"],
      membershipAction: "ensure",
      linkPolicy: "use",
    }, { actor: "test" })).rejects.toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: "workspace_contains_memory_spaces",
          entityId: "memory-container",
        }),
      ]),
    });

    await expect(service.bulkUpdate({
      project: project.id,
      workspaceIds: ["memory-container", "agent-workspace"],
      membershipAction: "remove",
    }, { actor: "heal" })).resolves.toMatchObject({
      ok: true,
      summary: { updated: 2, failed: 0 },
    });

    await service.bulkUpdate({
      project: project.id,
      memoryIds: ["mixed-memory"],
      workspaceIds: ["mixed-workspace"],
      membershipAction: "ensure",
      linkPolicy: "manage",
    }, { actor: "test" });
    setGlobalMemoryAccess({
      memoryId: "mixed-memory",
      enabled: true,
      linkPolicy: "use",
    });
    const asymmetric = await service.inspect({
      project: project.id,
      kind: "memory_spaces",
      membership: "linked",
      agentId: "main",
    }, { actor: "test" });
    expect(asymmetric.items).toContainEqual(expect.objectContaining({
      id: "mixed-memory",
      linkPolicy: "manage",
      globalLinkPolicy: "use",
      access: expect.objectContaining({ via: "project", write: true }),
    }));
    const preview = await service.preview({ project: project.id, agentId: "main" }, { actor: "test" });
    expect(preview.automatic).toContainEqual(expect.objectContaining({
      sourceId: "fold:mixed-memory",
      via: "memory",
      projectRelation: "direct",
    }));
    expect(preview.automatic).toContainEqual(expect.objectContaining({
      sourceId: "fold:mixed-workspace",
      via: "workspace",
      projectRelation: "direct",
    }));
    expect(preview.unavailable).not.toContainEqual(expect.objectContaining({
      resources: [{ entityType: "workspace", entityId: "plain-workspace" }],
    }));
    await service.bulkUpdate({
      project: project.id,
      memoryIds: ["mixed-memory"],
      workspaceIds: ["mixed-workspace"],
      membershipAction: "remove",
    }, { actor: "test" });

    const memoryAfter = await service.inspect({
      project: project.id,
      kind: "memory_spaces",
      membership: "linked",
    }, { actor: "test" });
    expect(memoryAfter.items).toContainEqual(expect.objectContaining({
      id: "mixed-memory",
      membership: "inherited",
      membershipMutable: false,
      linkPolicy: "use",
    }));
    const workspaceAfter = await service.inspect({
      project: project.id,
      kind: "workspaces",
      membership: "linked",
    }, { actor: "test" });
    expect(workspaceAfter.items).toContainEqual(expect.objectContaining({
      id: "mixed-workspace",
      membership: "inherited",
      membershipMutable: false,
      linkPolicy: "use",
    }));
  });
});
