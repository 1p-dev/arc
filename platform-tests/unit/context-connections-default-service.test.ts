import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

/**
 * The wiring reaches the domain-event publisher through
 * `player-one/plugin-sdk/player-one-domain-events`, which re-exports this module with live
 * bindings -- so doubling the REAL module bites on both sides of the move,
 * where doubling the seam would go inert the moment the wiring becomes runtime
 * code that imports the publisher directly.
 */
vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/infra/domain-events/publishers.js")>()),
  emitContextConnectionsUpdated: vi.fn(),
}));

import { clearAgentProfileCache } from "../../runtime/src/agents/agent-registry.js";
import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import { emitContextConnectionsUpdated } from "../../runtime/src/infra/domain-events/publishers.js";
import { createManualFoldSource } from "../../runtime/src/context-sources/store.js";
import { DEFAULT_PROJECT_ID, PASSTHROUGH_AGENT_ID } from "../../runtime/src/projects/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { upsertFoldSource } from "../../runtime/src/context-sources/store.js";
import {
  clearContextConnectionsServiceForTests,
  getContextConnectionsService,
} from "../../runtime/src/context-connections/default-service.js";
import { listSources } from "../../runtime/src/context-sources/service.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { setGlobalMemoryAccess, setProjectMemoryAccess } from "../../runtime/src/memory-space-registry/attach.js";
import {
  createProject,
  getGlobalLink,
  listProjectsForEntity,
  setGlobalLink,
  setProjectLink,
} from "player-one/plugin-sdk/projects";

let directory: string;
let previousStateDir: string | undefined;
let previousConfigPath: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-connections-default-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  // The agent roster comes from the registration authority, and an unreadable
  // one deliberately yields reserved system agents only, so main would not
  // exist. Without an explicit state dir this resolved against the developer's
  // own machine and passed or failed by accident of what was installed there.
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = join(directory, "1p.json");
  mkdirSync(join(directory, "agents", "main"), { recursive: true });
  writeFileSync(
    join(directory, "agents", "main", "agent.json"),
    `${JSON.stringify({ schemaVersion: 1, agent: { id: "main" } })}\n`,
  );
  writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, "{}\n");
  clearAgentProfileCache();
  // The wiring is a global singleton now, so a service built against an earlier
  // case's temp state dir would otherwise be handed to this one.
  clearContextConnectionsServiceForTests();
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  clearAgentProfileCache();
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
  else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  rmSync(directory, { recursive: true, force: true });
});

/**
 * Register an agent the way the authority reads it in this lane.
 *
 * Registration is `agents.list` in the config file and nowhere else: agent
 * FILES are off under vitest (`agentFilesMode` defaults to "off" when VITEST is
 * set), so a lone `agents/<id>/agent.json` admits nobody. `profile.json` on
 * disk carries the routing card the wiring maps onto its agent rows.
 */
const registeredAgents = new Map<string, Record<string, unknown>>();

function registerAgentFixture(
  agentId: string,
  card: { description?: string; strengths?: string; sandbox?: Record<string, unknown> } = {},
): void {
  const agentDir = join(directory, "agents", agentId);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "agent.json"),
    `${JSON.stringify({ schemaVersion: 1, agent: { id: agentId } })}\n`,
  );
  writeFileSync(
    join(agentDir, "profile.json"),
    `${JSON.stringify({
      agentId,
      name: agentId,
      domain: "test",
      role: "worker",
      capabilities: [],
      strengths: card.strengths ?? "",
      antiPatterns: [],
      ...(card.description === undefined ? {} : { description: card.description }),
    })}\n`,
  );
  registeredAgents.set(agentId, {
    id: agentId,
    name: agentId,
    ...(card.sandbox ? { sandbox: card.sandbox } : {}),
  });
  writeConfig();
}

/** Rewrite the config the roster and the sandbox flag both read. The sandbox
 *  cache is keyed on mtime, so it is dropped explicitly rather than trusted to
 *  notice a rewrite inside the same millisecond. */
function writeConfig(): void {
  writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH!,
    `${JSON.stringify({
      agents: { list: [{ id: "main", name: "main" }, ...registeredAgents.values()] },
    })}\n`,
  );
  invalidateSandboxCache();
  clearAgentProfileCache();
}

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
      // An item is named by its registry id; the slug rides beside it.
      slug: "mixed-memory",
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
      // An item is named by its registry id; the slug rides beside it.
      slug: "mixed-memory",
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
      // An item is named by its registry id; the slug rides beside it.
      slug: "mixed-memory",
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

/**
 * The wiring's own contract (chunk 20 pins, 2026-08-30).
 *
 * The 24 cases in `context-connections.test.ts` drive the SERVICE against a
 * fixture, which proves the service and says nothing about the adapters that
 * bind it to the real stores. These cases drive `getContextConnectionsService()`
 * -- the default wiring -- against real `1p.db` / `orchestration.db` fixtures,
 * so every translation the wiring performs is observable at the service surface
 * it feeds. They must read the same before and after the wiring moves into the
 * runtime.
 */
describe("context connections default wiring", () => {
  it("hands every caller the same wiring instance", async () => {
    const first = await getContextConnectionsService();
    const second = await getContextConnectionsService();
    expect(second).toBe(first);
  });

  it("binds the canonical default project, primary agent and passthrough agent", async () => {
    const service = await getContextConnectionsService();

    // defaultProjectId AND passthroughAgentId: an unlinked passthrough agent
    // reports the Default Project rather than an empty membership list.
    const passthrough = await service.entityProjects(
      { kind: "agents", entityId: PASSTHROUGH_AGENT_ID },
      { actor: "test" },
    );
    expect(passthrough.projectIds).toEqual([DEFAULT_PROJECT_ID]);
    expect(passthrough.membershipMutable).toBe(false);

    // primaryAgentId "main": its memberships are reported locked and immutable.
    const primary = await service.entityProjects(
      { kind: "agents", entityId: "main" },
      { actor: "test" },
    );
    expect(primary.membershipMutable).toBe(false);
    expect(primary.lockedProjectIds).toEqual(primary.projectIds);

    // passthroughAgentId: it cannot manage connections when access is required.
    await expect(service.inspect(
      { project: DEFAULT_PROJECT_ID, kind: "agents" },
      { actor: "test", callerAgentId: PASSTHROUGH_AGENT_ID, requireProjectAccess: true },
    )).rejects.toMatchObject({ code: "passthrough_agent_not_manageable" });
  });

  it("resolves a project by name as well as by id", async () => {
    const project = createProject({ name: "Named Lookup", description: "By name" });
    const service = await getContextConnectionsService();

    const byName = await service.inspect({ project: "Named Lookup", kind: "agents" }, { actor: "test" });
    expect(byName.project).toEqual({
      id: project.id,
      name: "Named Lookup",
      description: "By name",
    });
    const byId = await service.inspect({ project: project.id, kind: "agents" }, { actor: "test" });
    expect(byId.project).toEqual(byName.project);

    await expect(service.inspect({ project: "no such project", kind: "agents" }, { actor: "test" }))
      .rejects.toMatchObject({ code: "project_not_found" });
  });

  it("lists agents from the registration authority with the strengths fallback and the sandbox flag", async () => {
    registerAgentFixture("describer", { description: "Writes the copy." });
    registerAgentFixture("strong", { strengths: "Plans trips." });
    registerAgentFixture("jailed", {
      description: "Customer facing.",
      sandbox: { mode: "docker" },
    });
    const service = await getContextConnectionsService();

    const agents = await service.inspect(
      { project: DEFAULT_PROJECT_ID, kind: "agents", membership: "all" },
      { actor: "test" },
    );
    const byId = new Map(agents.items.map((item) => [item.id, item]));
    // description wins when present; strengths is the fallback the wiring maps.
    expect(byId.get("describer")).toMatchObject({ description: "Writes the copy.", sandboxed: false });
    expect(byId.get("strong")).toMatchObject({ description: "Plans trips.", sandboxed: false });
    expect(byId.get("jailed")).toMatchObject({ sandboxed: true });
  });

  it("lists only manual sources and hides the resource-derived bindings", async () => {
    const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at,
      space_kind, owner_agent_id
    ) VALUES ('derived-memory', ?, ?, 'internal', NULL, '[]', ?, 'derived-memory', ?, 0, ?, ?, 'shared', NULL)`)
      .run(
        directory,
        join(directory, "derived-memory"),
        JSON.stringify({ audience: "internal", owners: [], agents: {} }),
        "33333333-3333-4333-8333-333333333333",
        now,
        now,
      );
    listSources();
    upsertFoldSource({
      id: "fold:derived-memory",
      name: "Derived memory source",
      config: { slug: "derived-memory" },
      foldProjectId: "33333333-3333-4333-8333-333333333333",
    });
    createManualFoldSource({
      id: "manual-docs",
      name: "Manual docs",
      description: "Hand-registered",
      endpointUrl: "https://fold-manual.invalid",
      foldProjectId: "66666666-6666-4666-8666-666666666666",
      config: { slug: "manual-docs" },
    });

    const service = await getContextConnectionsService();
    const sources = await service.inspect(
      { project: DEFAULT_PROJECT_ID, kind: "sources", membership: "all" },
      { actor: "test" },
    );
    const ids = sources.items.map((item) => item.id);
    expect(ids).toContain("manual-docs");
    expect(ids).not.toContain("fold:derived-memory");
    expect(sources.items.find((item) => item.id === "manual-docs")).toMatchObject({
      entityType: "source",
      name: "Manual docs",
      description: "Hand-registered",
      sourceType: "fold",
    });
  });

  it("maps Memory Spaces and standalone Workspaces onto their Fold sources", async () => {
    const now = new Date().toISOString();
    const memoryFoldProjectId = "44444444-4444-4444-8444-444444444444";
    const workspaceFoldProjectId = "55555555-5555-4555-8555-555555555555";
    getDb().prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at,
      space_kind, owner_agent_id, title, summary
    ) VALUES ('mapped-memory', ?, ?, 'internal', 'The purpose line', '[]', ?, 'mapped-memory', ?, 0, ?, ?, 'shared', NULL, 'Mapped Memory', 'The summary line')`)
      .run(
        directory,
        join(directory, "mapped-memory"),
        JSON.stringify({ audience: "internal", owners: ["main"], agents: {} }),
        memoryFoldProjectId,
        now,
        now,
      );
    getDb().prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at,
      space_kind, owner_agent_id
    ) VALUES ('bare-memory', ?, ?, 'internal', 'Only a purpose', '[]', ?, NULL, NULL, 0, ?, ?, 'shared', NULL)`)
      .run(directory, join(directory, "bare-memory"), JSON.stringify({ audience: "internal", owners: [], agents: {} }), now, now);
    getDb().prepare(`INSERT INTO workspaces (
      id, slug, name, description, localPath, isDefault, createdAt, updatedAt, kind, foldProjectId
    ) VALUES ('mapped-workspace', 'mapped-workspace', 'Mapped Workspace', 'A shared one', ?, 0, ?, ?, 'workspace', ?)`)
      .run(join(directory, "mapped-workspace"), now, now, workspaceFoldProjectId);
    getDb().prepare(`INSERT INTO workspaces (
      id, slug, name, description, localPath, isDefault, createdAt, updatedAt, kind, foldProjectId
    ) VALUES ('unattached-workspace', 'unattached-workspace', 'Unattached', NULL, ?, 0, ?, ?, 'workspace', NULL)`)
      .run(join(directory, "unattached-workspace"), now, now);
    listSources();
    upsertFoldSource({
      id: "fold:mapped-memory",
      name: "Mapped memory source",
      config: { slug: "mapped-memory" },
      foldProjectId: memoryFoldProjectId,
    });
    upsertFoldSource({
      id: "fold:mapped-workspace",
      name: "Mapped workspace source",
      config: { slug: "mapped-workspace" },
      foldProjectId: workspaceFoldProjectId,
    });

    const service = await getContextConnectionsService();
    const memories = await service.inspect(
      { project: DEFAULT_PROJECT_ID, kind: "memory_spaces", membership: "all" },
      { actor: "test" },
    );
    // title wins over slug for the name; summary wins over purpose.
    expect(memories.items).toContainEqual(expect.objectContaining({
      // An item is named by its registry id; the slug rides beside it.
      slug: "mapped-memory",
      name: "Mapped Memory",
      description: "The summary line",
      owners: ["main"],
      sourceId: "fold:mapped-memory",
      binding: "bound",
    }));
    // no title, no summary: the slug names it and the purpose describes it.
    expect(memories.items).toContainEqual(expect.objectContaining({
      // An item is named by its registry id; the slug rides beside it.
      slug: "bare-memory",
      name: "bare-memory",
      description: "Only a purpose",
      sourceId: null,
      binding: "missing",
    }));

    const workspaces = await service.inspect(
      { project: DEFAULT_PROJECT_ID, kind: "workspaces", membership: "all" },
      { actor: "test" },
    );
    expect(workspaces.items).toContainEqual(expect.objectContaining({
      id: "mapped-workspace",
      name: "Mapped Workspace",
      description: "A shared one",
      workspaceKind: "workspace",
      sourceId: "fold:mapped-workspace",
      binding: "bound",
    }));
    expect(workspaces.items).toContainEqual(expect.objectContaining({
      id: "unattached-workspace",
      sourceId: null,
      binding: "not_attached",
    }));
  });

  it("reads and writes an entity's project memberships through the store", async () => {
    const first = createProject({ name: "Assignment One" });
    const second = createProject({ name: "Assignment Two" });
    registerAgentFixture("mover", { description: "Moves between projects." });
    const service = await getContextConnectionsService();

    const before = await service.entityProjects({ kind: "agents", entityId: "mover" }, { actor: "test" });
    expect(before.projectIds).not.toContain(first.id);

    await service.bulkUpdate({
      project: first.id,
      agentIds: ["mover"],
      membershipAction: "ensure",
    }, { actor: "test" });
    await service.bulkUpdate({
      project: second.id,
      agentIds: ["mover"],
      membershipAction: "ensure",
    }, { actor: "test" });

    const after = await service.entityProjects({ kind: "agents", entityId: "mover" }, { actor: "test" });
    expect(after.projectIds).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(after.membershipMutable).toBe(true);
    expect(listProjectsForEntity("agent", "mover").map((project) => project.id))
      .toEqual(expect.arrayContaining([first.id, second.id]));

    await service.bulkUpdate({
      project: second.id,
      agentIds: ["mover"],
      membershipAction: "remove",
    }, { actor: "test" });
    const removed = await service.entityProjects({ kind: "agents", entityId: "mover" }, { actor: "test" });
    expect(removed.projectIds).not.toContain(second.id);
    expect(removed.projectIds).toContain(first.id);
  });

  it("writes global Workspace policy through the global link store and refuses unconfirmed manage", async () => {
    const project = createProject({ name: "Global Policy" });
    const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO workspaces (
      id, slug, name, description, localPath, isDefault, createdAt, updatedAt, kind, foldProjectId
    ) VALUES ('global-workspace', 'global-workspace', 'Global Workspace', NULL, ?, 0, ?, ?, 'workspace', NULL)`)
      .run(join(directory, "global-workspace"), now, now);
    const service = await getContextConnectionsService();

    // Prevalidation refuses before any adapter runs, so nothing is written.
    // (The wiring carries its own "global Workspace manage requires explicit
    // confirmation" guard behind this one; it is unreachable through the
    // service, which is the point of keeping both.)
    await expect(service.bulkUpdate({
      project: project.id,
      workspaceIds: ["global-workspace"],
      membershipAction: "ensure",
      connectionScope: "global",
      linkPolicy: "manage",
    }, { actor: "test" })).rejects.toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "global_write_confirmation_required" }),
      ]),
    });
    expect(getGlobalLink("workspace", "global-workspace")).toBeNull();

    const confirmed = await service.bulkUpdate({
      project: project.id,
      workspaceIds: ["global-workspace"],
      membershipAction: "ensure",
      connectionScope: "global",
      linkPolicy: "manage",
      confirmGlobalWrite: true,
    }, { actor: "test" });
    expect(confirmed.summary).toMatchObject({ updated: 1, failed: 0 });
    expect(getGlobalLink("workspace", "global-workspace")).toMatchObject({ access: "manage" });

    // Idempotence: the wiring reads the current link first, so a repeat is
    // "unchanged" rather than a second write.
    const repeat = await service.bulkUpdate({
      project: project.id,
      workspaceIds: ["global-workspace"],
      membershipAction: "ensure",
      connectionScope: "global",
      linkPolicy: "manage",
      confirmGlobalWrite: true,
    }, { actor: "test" });
    expect(repeat.summary).toMatchObject({ unchanged: 1, updated: 0 });

    const disabled = await service.bulkUpdate({
      project: project.id,
      workspaceIds: ["global-workspace"],
      membershipAction: "remove",
      connectionScope: "global",
    }, { actor: "test" });
    expect(disabled.summary).toMatchObject({ updated: 1, failed: 0 });
    expect(getGlobalLink("workspace", "global-workspace")).toBeNull();
  });

  it("previews with the canonical runtime source cap and the project's skills", async () => {
    const project = createProject({ name: "Preview Scope" });
    const service = await getContextConnectionsService();
    const preview = await service.preview({ project: project.id, agentId: "main" }, { actor: "test" });
    // MAX_SEARCH_SOURCES, the context_search fan-out ceiling, is what the
    // wiring passes as sourceLimit. A different number here is a behaviour
    // change to every project's runtime search.
    expect(preview.runtimeSourceLimit.cap).toBe(8);
    expect(preview.runtimeSourceLimit.applied).toBe(false);
    expect(Array.isArray(preview.projectSkills)).toBe(true);
  });

  it("announces one context_connections.updated carrying the projects it changed", async () => {
    const project = createProject({ name: "Announcing" });
    registerAgentFixture("announced", { description: "Gets moved." });
    const service = await getContextConnectionsService();
    vi.mocked(emitContextConnectionsUpdated).mockClear();

    await service.bulkUpdate({
      project: project.id,
      agentIds: ["announced"],
      membershipAction: "ensure",
    }, { actor: "test" });

    expect(vi.mocked(emitContextConnectionsUpdated)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(emitContextConnectionsUpdated)).toHaveBeenCalledWith(
      [project.id],
      expect.objectContaining({
        projectIds: [project.id],
        summary: expect.objectContaining({ total: 1, updated: 1 }),
      }),
    );
  });
});
