import { describe, expect, it } from "vitest";

import {
  createContextConnectionsService,
  type ConnectionAccessJson,
  type ConnectionMemoryRecord,
  type ContextConnectionsService,
  type ContextConnectionsServiceDependencies,
} from "../../plugin/src/context-connections/service.js";
import {
  ContextConnectionsError,
  type ContextSourceResolution,
} from "../../plugin/src/context-connections/types.js";
import { registerContextConnectionsRpcs } from "../../plugin/src/rpc/context-connections.js";
import { createContextConnectionsTool } from "../../plugin/src/tools/context-connections.js";
import { TOOLS_ANY_ACTIVE } from "../../plugin/src/agent-tool-groups.js";

function access(
  audience: "internal" | "public" = "internal",
  owners: string[] = [],
  agents: Record<string, { r: boolean; w: boolean; s: boolean }> = {
    "*": { r: false, w: true, s: false },
  },
): ConnectionAccessJson {
  return { audience, owners, agents };
}

function resolution(
  ids: string[],
  rejected: ContextSourceResolution["rejected"] = [],
): ContextSourceResolution {
  return {
    allowedSourceIds: ids,
    provenance: Object.fromEntries(ids.map((id) => [id, {
      via: id.startsWith("mem-") ? "memory" : id.startsWith("ws-") ? "workspace" : "project_connection",
      projectRelation: "direct",
    }])),
    rejected,
    usableDynamicSource: ids.length > 0,
    diagnostics: {
      candidateCount: ids.length + rejected.length,
      memoryScopedCandidateCount: ids.filter((id) => id.startsWith("mem-")).length,
      workspaceScopedCandidateCount: ids.filter((id) => id.startsWith("ws-")).length,
    },
  };
}

type Harness = {
  service: ContextConnectionsService;
  deps: ContextConnectionsServiceDependencies;
  state: {
    setMembershipCalls: Array<{ entityType: string; entityId: string; projectIds: string[] }>;
    sourceWrites: Array<{ projectId: string; sourceIds: string[] }>;
    accessWrites: Array<{ memoryId: string; access: ConnectionAccessJson; actor: string }>;
    events: Array<{ projectIds: string[]; payload: Record<string, unknown> }>;
    memberships: Map<string, string[]>;
    memories: Map<string, ConnectionMemoryRecord>;
  };
};

function makeHarness(options: {
  sourceLimit?: number;
  sandboxed?: string[];
  failMembershipFor?: string;
  resolveSources?: ContextConnectionsServiceDependencies["resolveSources"];
  projectSourceIds?: string[];
} = {}): Harness {
  const projects = [
    { id: "default", name: "Default", description: null },
    { id: "p1", name: "Project One", description: "First" },
    { id: "p2", name: "Project Two", description: null },
  ];
  const memories = new Map<string, ConnectionMemoryRecord>([
    ["mem", {
      id: "mem",
      name: "Shared memory",
      description: "A shared space",
      audience: "internal",
      access: access(),
      sourceId: "mem-source",
    }],
    ["public", {
      id: "public",
      name: "Public memory",
      description: null,
      audience: "public",
      access: access("public"),
      sourceId: "mem-public",
    }],
    ["owned", {
      id: "owned",
      name: "Owned memory",
      description: null,
      audience: "internal",
      access: access("internal", ["main"]),
      sourceId: "mem-owned",
    }],
    ["unbound", {
      id: "unbound",
      name: "Unbound memory",
      description: null,
      audience: "internal",
      access: access(),
      sourceId: null,
    }],
  ]);
  const agents = [
    { id: "main", name: "Easy", description: "Main agent" },
    { id: "a", name: "Agent A", description: null },
    { id: "b", name: "Agent B", description: null },
    { id: "system", name: "System", description: null },
    { id: "passthrough", name: "Passthrough", description: null },
  ];
  const workspaces = [
    { id: "ws", name: "Workspace", description: null, kind: "workspace" as const, sourceId: "ws-source" },
    { id: "ws-unbound", name: "Unbound workspace", description: null, kind: "workspace" as const, sourceId: null },
  ];
  const sources = [
    { id: "source-1", type: "fold" as const, name: "Source 1", description: null },
    { id: "source-2", type: "fold" as const, name: "Source 2", description: null },
    { id: "source-3", type: "fold" as const, name: "Source 3", description: null },
    { id: "mem-source", type: "fold" as const, name: "Memory source", description: null },
    { id: "mem-public", type: "fold" as const, name: "Public memory source", description: null },
    { id: "mem-owned", type: "fold" as const, name: "Owned memory source", description: null },
    { id: "ws-source", type: "fold" as const, name: "Workspace source", description: null },
    { id: "unrelated", type: "fold" as const, name: "Unrelated", description: null },
  ];
  const memberships = new Map<string, string[]>([
    ["agent:main", ["p1"]],
    ["agent:a", ["p1"]],
    ["agent:b", ["p2"]],
    ["agent:system", projects.map((project) => project.id)],
    ["memory:mem", ["p1"]],
    ["memory:unbound", ["p1"]],
    ["workspace:ws", ["p1"]],
    ["workspace:ws-unbound", ["p1"]],
  ]);
  const setMembershipCalls: Harness["state"]["setMembershipCalls"] = [];
  const sourceWrites: Harness["state"]["sourceWrites"] = [];
  const accessWrites: Harness["state"]["accessWrites"] = [];
  const events: Harness["state"]["events"] = [];
  const projectSourceIds = [...(options.projectSourceIds ?? ["source-1"])];
  const sandboxed = new Set(options.sandboxed ?? []);

  const deps: ContextConnectionsServiceDependencies = {
    defaultProjectId: "default",
    passthroughAgentId: "passthrough",
    sourceLimit: options.sourceLimit ?? 8,
    resolveProject(value) {
      const project = projects.find((candidate) => candidate.id === value || candidate.name === value);
      if (!project) throw new Error("project_not_found");
      return project.id;
    },
    listProjects: () => projects.map((project) => ({ ...project })),
    listProjectLinks(projectId, entityType) {
      const rows = agents
        .filter((agent) => entityType === "agent" && memberships.get(`agent:${agent.id}`)?.includes(projectId))
        .map((agent) => ({
          entityId: agent.id,
          mutable: agent.id !== "system",
          relation: agent.id === "system" ? "inherited" as const : "direct" as const,
        }));
      if (entityType === "memory") {
        return [...memories.values()]
          .filter((memory) => memberships.get(`memory:${memory.id}`)?.includes(projectId))
          .map((memory) => ({
            entityId: memory.id,
            mutable: memory.id !== "unbound",
            relation: memory.id === "unbound" ? "inherited" as const : "direct" as const,
          }));
      }
      if (entityType === "workspace") {
        return workspaces
          .filter((workspace) => memberships.get(`workspace:${workspace.id}`)?.includes(projectId))
          .map((workspace) => ({
            entityId: workspace.id,
            mutable: workspace.id !== "ws-unbound",
            relation: workspace.id === "ws-unbound" ? "inherited" as const : "direct" as const,
          }));
      }
      return rows;
    },
    listProjectsForEntity(entityType, entityId) {
      const ids = memberships.get(`${entityType}:${entityId}`) ?? [];
      return projects.filter((project) => ids.includes(project.id));
    },
    setEntityProjects(entityType, entityId, ids) {
      if (options.failMembershipFor === entityId) throw new Error("write exploded");
      setMembershipCalls.push({ entityType, entityId, projectIds: [...ids] });
      memberships.set(`${entityType}:${entityId}`, [...ids]);
    },
    listAgents: () => agents.map((agent) => ({ ...agent })),
    isAgentSandboxed: (agentId) => sandboxed.has(agentId),
    listMemories: () => [...memories.values()].map((memory) => ({
      ...memory,
      access: structuredClone(memory.access),
    })),
    getMemory: (memoryId) => {
      const memory = memories.get(memoryId);
      return memory ? { ...memory, access: structuredClone(memory.access) } : null;
    },
    updateMemoryAccess(memoryId, next, actor) {
      accessWrites.push({ memoryId, access: structuredClone(next), actor });
      const memory = memories.get(memoryId)!;
      memories.set(memoryId, { ...memory, access: structuredClone(next) });
    },
    listWorkspaces: () => workspaces.map((workspace) => ({ ...workspace })),
    listSources: () => sources.map((source) => ({ ...source })),
    listProjectSkills: () => [{ name: "project-skill", library: "skills", visibility: "search" }],
    listProjectSourceLinks: () => projectSourceIds.map((sourceId) => ({
      sourceId,
      mutable: true,
      relation: "direct",
    })),
    getProjectSourceIds: () => [...projectSourceIds],
    setProjectSourceIds(projectId, ids) {
      sourceWrites.push({ projectId, sourceIds: [...ids] });
      projectSourceIds.splice(0, projectSourceIds.length, ...ids);
    },
    resolveSources: options.resolveSources ?? ((_agentId, _projectId, _sources, selection) =>
      selection.kind === "automatic" ? resolution(["source-1", "mem-source", "ws-source"]) : resolution(["source-1", "mem-source", "ws-source"])),
    emitUpdated(projectIds, payload) {
      events.push({ projectIds: [...projectIds], payload });
    },
  };
  return {
    deps,
    service: createContextConnectionsService(deps),
    state: { setMembershipCalls, sourceWrites, accessWrites, events, memberships, memories },
  };
}

describe("context connections service", () => {
  it("paginates project-scoped agent lists and keeps inherited system agents locked", async () => {
    const { service } = makeHarness();
    const first = await service.inspect({
      project: "p1",
      kind: "agents",
      membership: "linked",
      limit: 2,
    }, { actor: "ui" });

    expect(first.project).toEqual({ id: "p1", name: "Project One", description: "First" });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    const second = await service.inspect({
      project: "p1",
      kind: "agents",
      membership: "linked",
      limit: 2,
      cursor: first.nextCursor!,
    }, { actor: "ui" });
    const items = [...first.items, ...second.items];
    expect(items.some((item) => item.id === "passthrough")).toBe(false);
    expect(items.find((item) => item.id === "system")).toMatchObject({
      membership: "inherited",
      membershipMutable: false,
    });
  });

  it("previews only project candidates, applies the shared source cap and explains non-Fold context", async () => {
    const explicitSelections: string[][] = [];
    const { service } = makeHarness({
      sourceLimit: 2,
      projectSourceIds: ["source-1", "source-2", "source-3"],
      resolveSources(_agentId, _projectId, _sources, selection) {
        if (selection.kind === "automatic") {
          return resolution(["source-1", "source-2", "source-3", "mem-source", "ws-source"]);
        }
        explicitSelections.push([...selection.sourceIds]);
        return resolution(
          ["source-1", "source-2", "source-3", "mem-source", "ws-source"],
          [{ sourceId: "mem-owned", reason: "memory_read_access_denied", projectRelations: ["direct"] }],
        );
      },
    });

    const preview = await service.preview({ project: "p1", agentId: "main" }, { actor: "ui" });
    expect(preview.project).toEqual({ id: "p1", name: "Project One", description: "First" });
    expect(preview.automatic.map((item) => item.sourceId)).toEqual(["source-1", "source-2"]);
    expect(preview.runtimeSourceLimit).toEqual({
      cap: 2,
      applied: true,
      searchedSourceIds: ["source-1", "source-2"],
      trimmedSourceIds: ["source-3", "mem-source", "ws-source"],
    });
    expect(preview.unavailable.filter((item) => item.reason === "trimmed_by_source_limit")).toHaveLength(3);
    expect(preview.unavailable).toContainEqual(expect.objectContaining({
      resources: [{ entityType: "memory", entityId: "unbound" }],
      reason: "missing_fold_binding",
      projectRelations: ["inherited"],
    }));
    expect(preview.projectSkills).toEqual([{ name: "project-skill", library: "skills", visibility: "search" }]);
    expect(preview.alwaysAvailable.map((item) => item.provider)).toContain("fts5");
    expect(explicitSelections[0]).not.toContain("unrelated");
  });

  it.each([
    ["use_for_context", { r: true, w: true, s: true }],
    ["use_for_work", { r: true, w: true, s: true }],
    ["read_only", { r: true, w: false, s: false }],
    ["remove_access", { r: false, w: false, s: false }],
  ] as const)("applies the %s access preset with one grouped memory write", async (preset, expected) => {
    const { service, state } = makeHarness();
    const result = await service.bulkUpdate({
      project: "p1",
      agentIds: ["a", "b"],
      memoryIds: ["mem"],
      accessPreset: preset,
    }, { actor: "tester" });

    expect(result.ok).toBe(true);
    expect(state.accessWrites).toHaveLength(1);
    expect(state.accessWrites[0]!.access.agents.a).toEqual(expected);
    expect(state.accessWrites[0]!.access.agents.b).toEqual(expected);
    expect(state.setMembershipCalls).toHaveLength(0);
  });

  it("serialises concurrent updates to one Memory Space so named rows are not lost", async () => {
    const harness = makeHarness();
    harness.deps.getMemory = async (memoryId) => {
      const memory = harness.state.memories.get(memoryId);
      const snapshot = memory ? { ...memory, access: structuredClone(memory.access) } : null;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return snapshot;
    };
    harness.deps.updateMemoryAccess = async (memoryId, next, actor) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      harness.state.accessWrites.push({ memoryId, access: structuredClone(next), actor });
      const memory = harness.state.memories.get(memoryId)!;
      harness.state.memories.set(memoryId, { ...memory, access: structuredClone(next) });
    };

    await Promise.all([
      harness.service.bulkUpdate({
        project: "p1",
        agentIds: ["a"],
        memoryIds: ["mem"],
        accessPreset: "use_for_work",
      }, { actor: "first" }),
      harness.service.bulkUpdate({
        project: "p1",
        agentIds: ["b"],
        memoryIds: ["mem"],
        accessPreset: "use_for_work",
      }, { actor: "second" }),
    ]);

    expect(harness.state.memories.get("mem")!.access.agents).toMatchObject({
      a: { r: true, w: true, s: true },
      b: { r: true, w: true, s: true },
    });
    expect(harness.state.accessWrites).toHaveLength(2);
  });

  it("fully prevalidates confirmations, owners, inherited rows and derived sources before writing", async () => {
    const { service, state } = makeHarness({ sandboxed: ["a"] });
    await expect(service.bulkUpdate({
      project: "p1",
      agentIds: ["a", "main", "system"],
      memoryIds: ["public", "owned"],
      sourceIds: ["mem-source"],
      membershipAction: "remove",
      accessPreset: "remove_access",
    }, { actor: "ui" })).rejects.toMatchObject({
      code: "validation_failed",
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "resource_source_derived" }),
        expect.objectContaining({ code: "system_agent_membership_immutable" }),
        expect.objectContaining({ code: "owner_access_immutable" }),
      ]),
    });
    expect(state.setMembershipCalls).toHaveLength(0);
    expect(state.sourceWrites).toHaveLength(0);
    expect(state.accessWrites).toHaveLength(0);
  });

  it("requires explicit sandbox and public-write confirmation without reproducing policy client-side", async () => {
    const { service, state } = makeHarness({ sandboxed: ["a"] });
    await expect(service.bulkUpdate({
      project: "p1",
      agentIds: ["a"],
      memoryIds: ["public"],
      membershipAction: "ensure",
      accessPreset: "use_for_work",
    }, { actor: "ui" })).rejects.toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "sandbox_target_confirmation_required" }),
        expect.objectContaining({ code: "public_write_confirmation_required" }),
      ]),
    });
    expect(state.setMembershipCalls).toHaveLength(0);
    expect(state.accessWrites).toHaveLength(0);
  });

  it("enforces the source cap during prevalidation", async () => {
    const { service, state } = makeHarness({ sourceLimit: 2, projectSourceIds: ["source-1", "source-2"] });
    await expect(service.bulkUpdate({
      project: "p1",
      sourceIds: ["source-3"],
      membershipAction: "ensure",
    }, { actor: "ui" })).rejects.toMatchObject({
      issues: [expect.objectContaining({ code: "source_limit_exceeded" })],
    });
    expect(state.sourceWrites).toHaveLength(0);
  });

  it("keeps project removal separate from access and reports later partial failures", async () => {
    const { service, state } = makeHarness({ failMembershipFor: "b" });
    const result = await service.bulkUpdate({
      allCurrentProjects: true,
      agentIds: ["a", "b"],
      membershipAction: "remove",
    }, { actor: "ui" });

    expect(result.projectIds).toEqual(["default", "p1", "p2"]);
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityId: "a", status: "updated" }),
      expect.objectContaining({ entityId: "b", status: "failed" }),
    ]));
    expect(result.ok).toBe(false);
    expect(state.accessWrites).toHaveLength(0);
    expect(state.events).toHaveLength(1);
  });

  it("rejects projects outside an agent caller's scope", async () => {
    const { service } = makeHarness();
    await expect(service.inspect({ project: "p2", kind: "agents" }, {
      actor: "a",
      callerAgentId: "a",
      requireProjectAccess: true,
    })).rejects.toMatchObject({ code: "project_access_denied" });
  });
});

describe("context connections adapters", () => {
  it("makes the tool available to every regular active agent", () => {
    expect(TOOLS_ANY_ACTIVE).toContain("context_connections");
  });

  it("registers the three RPC methods and preserves structured validation errors", async () => {
    const handlers = new Map<string, (input: any) => Promise<void>>();
    const service = {
      inspect: async () => { throw new ContextConnectionsError("validation_failed", "No", [{ code: "confirm", message: "Confirm" }]); },
      preview: async () => ({}),
      bulkUpdate: async () => ({}),
    } as unknown as ContextConnectionsService;
    registerContextConnectionsRpcs({
      registerGatewayMethod(name: string, handler: (input: any) => Promise<void>) {
        handlers.set(name, handler);
      },
    } as any, service);

    expect([...handlers.keys()]).toEqual([
      "context_connections.inspect",
      "context_connections.preview",
      "context_connections.bulk_update",
    ]);
    let response: { ok: boolean; payload: any } | undefined;
    await handlers.get("context_connections.inspect")!({
      params: { project: "p1", kind: "agents" },
      respond(ok: boolean, payload: any) { response = { ok, payload }; },
    });
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "validation_failed",
        message: "No",
        issues: [{ code: "confirm", message: "Confirm" }],
      },
    });
  });

  it("defaults the tool to the current project and maps snake_case bulk fields", async () => {
    const calls: any[] = [];
    const service = {
      inspect: async () => ({}),
      preview: async () => ({}),
      bulkUpdate: async (input: unknown, context: unknown) => {
        calls.push({ input, context });
        return { ok: true };
      },
    } as unknown as ContextConnectionsService;
    const tool = createContextConnectionsTool("main", "session", service, () => "p1");
    const result = await tool.execute("call", {
      action: "bulk_update",
      agent_ids: ["a"],
      memory_ids: ["mem"],
      membership_action: "ensure",
      access_preset: "use_for_context",
    });

    expect(result.isError).toBeUndefined();
    expect(calls[0]).toMatchObject({
      input: {
        agentIds: ["a"],
        memoryIds: ["mem"],
        membershipAction: "ensure",
        accessPreset: "use_for_context",
      },
      context: {
        currentProjectId: "p1",
        callerAgentId: "main",
        requireProjectAccess: true,
      },
    });
  });

  it.each(["", "passthrough"])("fails closed for agent-tool caller identity %j", async (caller) => {
    let called = false;
    const service = {
      inspect: async () => { called = true; return {} as never; },
      preview: async () => { called = true; return {} as never; },
      bulkUpdate: async () => { called = true; return {} as never; },
    } as ContextConnectionsService;
    const tool = createContextConnectionsTool(caller, "session", service, () => "p1");
    const result = await tool.execute("call", { action: "inspect", kind: "agents" });
    const payload = JSON.parse(result.content[0]!.text);
    expect(result.isError).toBe(true);
    expect(payload.error).toMatch(/caller_identity_required|passthrough_agent_not_manageable/);
    expect(called).toBe(false);
  });
});
