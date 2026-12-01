import { TOOLS_ANY_ACTIVE } from "player-one/plugin-sdk/tool-policy";
import { describe, expect, it } from "vitest";
import { vi } from "vitest";
import { harnessProjectChangeRefusal } from "../../runtime/src/agents/harness-permissions/index.js";
import {
  createContextConnectionsService,
  type ConnectionAccessJson,
  type ConnectionMemoryRecord,
  type ConnectionWorkspaceRecord,
  type ContextConnectionsService,
  type ContextConnectionsServiceDependencies,
} from "../../runtime/src/context-connections/service.js";
import { createContextConnectionsTool } from "../../runtime/src/context-connections/tool.js";
import { ContextConnectionsError, type ContextSourceResolution } from "../../runtime/src/context-connections/types.js";
import { contextConnectionsHandlers } from "../../runtime/src/gateway/server-methods/context-connections.js";

// The RPC handlers are core since chunk 23 and reach the service through the
// default wiring, so the injection point is the wiring module, not a
// registrar parameter. The holder is filled by the RPC case below; every
// other case constructs its service directly.
const rpcServiceHolder = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../runtime/src/context-connections/default-service.js", () => ({
  getContextConnectionsService: () => rpcServiceHolder.current,
}));

function access(
  audience: "internal" | "public" = "internal",
  owners: string[] = [],
  agents: Record<string, { r: boolean; w: boolean; s: boolean }> = {
    "*": { r: false, w: true, s: false },
  },
): ConnectionAccessJson {
  return { audience, owners, agents };
}

function resolution(ids: string[], rejected: ContextSourceResolution["rejected"] = []): ContextSourceResolution {
  return {
    allowedSourceIds: ids,
    provenance: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          via: id.startsWith("mem-") ? "memory" : id.startsWith("ws-") ? "workspace" : "project_connection",
          projectRelation: "direct",
        },
      ]),
    ),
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
    removedStaleSources: string[];
    resourceWrites: Array<{
      action: "set" | "delete";
      entityType: "memory" | "workspace";
      entityId: string;
      projectId: string;
      linkPolicy?: "use" | "manage";
    }>;
    globalWrites: Array<{
      entityType: "memory" | "workspace";
      entityId: string;
      enabled: boolean;
      linkPolicy: "use" | "manage";
      confirmGlobalWrite: boolean;
    }>;
    /**
     * The link policy each entity currently holds, keyed
     * `<entityType>:<entityId>:<projectId>`.
     *
     * The harness needs it so a test can seed a link that ALREADY satisfies the
     * ensure under test: that is the case c6fa8c49f fixed, where an ensure
     * asking for `use` found a `manage` link and weakened it.
     */
    linkPolicies: Map<string, "use" | "manage">;
    events: Array<{ projectIds: string[]; payload: Record<string, unknown> }>;
    memberships: Map<string, string[]>;
    memories: Map<string, ConnectionMemoryRecord>;
  };
};

function makeHarness(
  options: {
    sourceLimit?: number;
    sandboxed?: string[];
    failMembershipFor?: string;
    resolveSources?: ContextConnectionsServiceDependencies["resolveSources"];
    projectSourceIds?: string[];
    includeUnavailableFoldWorkspace?: boolean;
    namedOnlySourceIds?: string[];
    /** A refusal the attach path answers a memory link write with. */
    refuseResourceWrite?: Error & { code?: string };
    /** Adds `conn`, a memory connected from an account. */
    withConnectedMemory?: boolean;
    /**
     * Harness agents, each a member of the projects named with its link's
     * access, judged by the harness rules themselves (`harnessProjectChangeRefusal`).
     */
    harnessLinks?: Record<string, Record<string, "use" | "manage">>;
  } = {},
): Harness {
  const projects = [
    { id: "default", name: "Default", description: null },
    { id: "p1", name: "Project One", description: "First" },
    { id: "p2", name: "Project Two", description: null },
  ];
  const memories = new Map<string, ConnectionMemoryRecord>([
    [
      "mem",
      {
        id: "mem",
        name: "Shared memory",
        description: "A shared space",
        spaceKind: "shared",
        ownerAgentId: null,
        audience: "internal",
        access: access(),
        sourceId: "mem-source",
      },
    ],
    [
      "public",
      {
        id: "public",
        name: "Public memory",
        description: null,
        spaceKind: "shared",
        ownerAgentId: null,
        audience: "public",
        access: access("public"),
        sourceId: "mem-public",
      },
    ],
    [
      "owned",
      {
        id: "owned",
        name: "Owned memory",
        description: null,
        spaceKind: "shared",
        ownerAgentId: null,
        audience: "internal",
        access: access("internal", ["main"]),
        sourceId: "mem-owned",
      },
    ],
    [
      "unbound",
      {
        id: "unbound",
        name: "Unbound memory",
        description: null,
        spaceKind: "shared",
        ownerAgentId: null,
        audience: "internal",
        access: access(),
        sourceId: null,
      },
    ],
    [
      "primary",
      {
        id: "primary",
        name: "Main primary memory",
        description: null,
        spaceKind: "agent",
        ownerAgentId: "main",
        audience: "internal",
        access: access("internal", ["main"]),
        sourceId: null,
      },
    ],
  ]);
  if (options.withConnectedMemory) {
    // A memory connected from an account: its places are the operator's and main's.
    memories.set("conn", {
      id: "conn",
      kind: "connected",
      name: "Launch notes",
      description: "Launch notes, kept at Fold",
      spaceKind: "shared",
      ownerAgentId: null,
      audience: "internal",
      access: access(),
      sourceId: "conn-source",
    });
  }
  const agents = [
    { id: "main", name: "Player One", description: "Main agent" },
    { id: "a", name: "Agent A", description: null },
    { id: "b", name: "Agent B", description: null },
    { id: "system", name: "System", description: null },
    { id: "passthrough", name: "Passthrough", description: null },
  ];
  const workspaces: ConnectionWorkspaceRecord[] = [
    {
      id: "ws",
      name: "Workspace",
      description: null,
      kind: "workspace",
      memorySpaceIds: [],
      foldAttached: true,
      sourceId: "ws-source",
    },
    {
      id: "ws-global",
      name: "Global workspace",
      description: null,
      kind: "workspace",
      memorySpaceIds: [],
      foldAttached: false,
      sourceId: null,
    },
    {
      id: "ws-unbound",
      name: "Unbound workspace",
      description: null,
      kind: "workspace",
      memorySpaceIds: [],
      foldAttached: false,
      sourceId: null,
    },
    {
      id: "ws-memory",
      name: "Memory workspace",
      description: null,
      kind: "workspace",
      memorySpaceIds: ["mem"],
      foldAttached: false,
      sourceId: null,
    },
    {
      id: "ws-agent",
      name: "Agent workspace",
      description: null,
      kind: "agent",
      agentId: "a",
      memorySpaceIds: [],
      foldAttached: false,
      sourceId: null,
    },
    {
      id: "ws-legacy-agent",
      name: "Legacy agent workspace",
      description: null,
      kind: "workspace",
      agentId: "b",
      memorySpaceIds: [],
      foldAttached: false,
      sourceId: null,
    },
    {
      id: "ws-files",
      name: "Agent files",
      description: null,
      kind: "files",
      agentId: "main",
      memorySpaceIds: [],
      foldAttached: false,
      sourceId: null,
    },
    {
      id: "ws-main",
      name: "Main workspace",
      description: null,
      kind: "agent",
      agentId: "main",
      memorySpaceIds: ["primary"],
      foldAttached: false,
      sourceId: null,
    },
  ];
  if (options.includeUnavailableFoldWorkspace) {
    workspaces.push({
      id: "ws-source-unavailable",
      name: "Workspace with unavailable Fold",
      description: null,
      kind: "workspace",
      memorySpaceIds: [],
      foldAttached: true,
      sourceId: null,
    });
  }
  const sources = [
    {
      id: "source-1",
      type: "fold" as const,
      name: "Source 1",
      description: null,
      custom: true,
      resourceDerived: false,
      instanceEndpoint: false,
    },
    {
      id: "source-2",
      type: "fold" as const,
      name: "Source 2",
      description: null,
      custom: true,
      resourceDerived: false,
      instanceEndpoint: false,
    },
    {
      id: "source-3",
      type: "fold" as const,
      name: "Source 3",
      description: null,
      custom: true,
      resourceDerived: false,
      instanceEndpoint: false,
    },
    {
      id: "mem-source",
      type: "fold" as const,
      name: "Memory source",
      description: null,
      custom: true,
      resourceDerived: true,
      instanceEndpoint: false,
    },
    {
      id: "mem-public",
      type: "fold" as const,
      name: "Public memory source",
      description: null,
      custom: false,
      resourceDerived: true,
      instanceEndpoint: false,
    },
    {
      id: "mem-owned",
      type: "fold" as const,
      name: "Owned memory source",
      description: null,
      custom: false,
      resourceDerived: true,
      instanceEndpoint: false,
    },
    {
      id: "ws-source",
      type: "fold" as const,
      name: "Workspace source",
      description: null,
      custom: false,
      resourceDerived: true,
      instanceEndpoint: false,
    },
    // A project on a Fold server this instance does not register: discovered
    // once, no credential of ours, still not connectable. The control for the
    // instance row below.
    {
      id: "unrelated",
      type: "fold" as const,
      name: "Discovered catalogue source",
      description: null,
      custom: false,
      resourceDerived: false,
      instanceEndpoint: false,
    },
    // A project on this instance's own Fold: discovered the same way, but the
    // instance holds its endpoint's token, so it is listed and connectable.
    {
      id: "instance-project",
      type: "fold" as const,
      name: "Instance project",
      description: null,
      custom: false,
      resourceDerived: false,
      instanceEndpoint: true,
    },
    // A second one, so "linking B leaves A linked" can be read.
    {
      id: "instance-project-2",
      type: "fold" as const,
      name: "Instance project two",
      description: null,
      custom: false,
      resourceDerived: false,
      instanceEndpoint: true,
    },
    // A Memory Space's index that happens to sit on this instance's own Fold:
    // being ours does not make it an ordinary source (issue #688).
    {
      id: "mem-on-instance",
      type: "fold" as const,
      name: "Space index on this instance",
      description: null,
      custom: false,
      resourceDerived: true,
      instanceEndpoint: true,
    },
    // A project on this instance's own Fold that the availability sweep found
    // gone from the endpoint's list (#700). Listed with its state, refused as
    // a new connection, removable.
    {
      id: "gone-project",
      type: "fold" as const,
      name: "Deleted project",
      description: null,
      custom: false,
      resourceDerived: false,
      instanceEndpoint: true,
      availability: "missing" as const,
      availabilityReason: "e1e9b993 is not in the endpoint's project list",
      availabilityCheckedAt: "2026-08-14T00:00:00.000Z",
    },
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
    ["workspace:ws-memory", ["p1"]],
    ["workspace:ws-agent", ["p1"]],
  ]);
  if (options.includeUnavailableFoldWorkspace) {
    memberships.set("workspace:ws-source-unavailable", ["p1"]);
  }
  const harnessLinks = options.harnessLinks ?? {};
  for (const [agentId, links] of Object.entries(harnessLinks)) {
    memberships.set(`agent:${agentId}`, Object.keys(links));
  }
  const setMembershipCalls: Harness["state"]["setMembershipCalls"] = [];
  const sourceWrites: Harness["state"]["sourceWrites"] = [];
  const removedStaleSources: string[] = [];
  const resourceWrites: Harness["state"]["resourceWrites"] = [];
  const globalWrites: Harness["state"]["globalWrites"] = [];
  const events: Harness["state"]["events"] = [];
  const projectSourceIds = [...(options.projectSourceIds ?? ["source-1"])];
  const sandboxed = new Set(options.sandboxed ?? []);
  const linkPolicies = new Map<string, "use" | "manage">();
  const globalResourceAccess = new Map<string, "use" | "manage">();

  const deps: ContextConnectionsServiceDependencies = {
    defaultProjectId: "default",
    primaryAgentId: "main",
    passthroughAgentId: "passthrough",
    projectChangeRefusal: (agentId, projectId) =>
      harnessProjectChangeRefusal(agentId, projectId, {
        isHarnessAgent: (id) => id in harnessLinks,
        linkAccess: (project, id) => harnessLinks[id]?.[project],
      }),
    sourceLimit: options.sourceLimit ?? 8,
    listNamedOnly: (_projectId, itemType) => (itemType === "source" ? [...(options.namedOnlySourceIds ?? [])] : []),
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
          access: "use" as const,
          mutable: agent.id !== "system",
          relation: agent.id === "system" ? ("inherited" as const) : ("direct" as const),
        }));
      if (entityType === "memory") {
        const direct = [...memories.values()]
          .filter((memory) => memberships.get(`memory:${memory.id}`)?.includes(projectId))
          .map((memory) => ({
            entityId: memory.id,
            access: linkPolicies.get(`memory:${memory.id}:${projectId}`) ?? "use",
            projectAccess: (linkPolicies.get(`memory:${memory.id}:${projectId}`) ?? "use") as "use" | "manage" | null,
            globalAccess: null as "use" | "manage" | null,
            mutable: memory.id !== "unbound",
            relation: memory.id === "unbound" ? ("inherited" as const) : ("direct" as const),
            global: false,
          }));
        for (const [key, access] of globalResourceAccess) {
          if (!key.startsWith("memory:")) continue;
          const entityId = key.slice("memory:".length);
          const existing = direct.find((link) => link.entityId === entityId);
          if (existing) {
            existing.access = existing.access === "manage" || access === "manage" ? "manage" : "use";
            existing.globalAccess = access;
            existing.global = true;
          } else {
            direct.push({
              entityId,
              access,
              projectAccess: null,
              globalAccess: access,
              mutable: false,
              relation: "inherited",
              global: true,
            });
          }
        }
        return direct;
      }
      if (entityType === "workspace") {
        const direct = workspaces
          .filter((workspace) => memberships.get(`workspace:${workspace.id}`)?.includes(projectId))
          .map((workspace) => ({
            entityId: workspace.id,
            access: linkPolicies.get(`workspace:${workspace.id}:${projectId}`) ?? "use",
            projectAccess: (linkPolicies.get(`workspace:${workspace.id}:${projectId}`) ?? "use") as
              | "use"
              | "manage"
              | null,
            globalAccess: null as "use" | "manage" | null,
            mutable: workspace.id !== "ws-unbound",
            relation: workspace.id === "ws-unbound" ? ("inherited" as const) : ("direct" as const),
            global: false,
          }));
        for (const [key, access] of globalResourceAccess) {
          if (!key.startsWith("workspace:")) continue;
          const entityId = key.slice("workspace:".length);
          const existing = direct.find((link) => link.entityId === entityId);
          if (existing) {
            existing.access = existing.access === "manage" || access === "manage" ? "manage" : "use";
            existing.globalAccess = access;
            existing.global = true;
          } else {
            direct.push({
              entityId,
              access,
              projectAccess: null,
              globalAccess: access,
              mutable: false,
              relation: "inherited",
              global: true,
            });
          }
        }
        return direct;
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
    setProjectResourceLink(entityType, entityId, projectId, linkPolicy) {
      if (options.refuseResourceWrite) throw options.refuseResourceWrite;
      resourceWrites.push({ action: "set", entityType, entityId, projectId, linkPolicy });
      const key = `${entityType}:${entityId}`;
      memberships.set(key, [...new Set([...(memberships.get(key) ?? []), projectId])]);
      linkPolicies.set(`${key}:${projectId}`, linkPolicy);
    },
    deleteProjectResourceLink(entityType, entityId, projectId) {
      resourceWrites.push({ action: "delete", entityType, entityId, projectId });
      const key = `${entityType}:${entityId}`;
      const current = memberships.get(key) ?? [];
      const next = current.filter((id) => id !== projectId);
      memberships.set(key, next);
      linkPolicies.delete(`${key}:${projectId}`);
      return next.length !== current.length;
    },
    getGlobalResourceLink(entityType, entityId) {
      const policy = globalResourceAccess.get(`${entityType}:${entityId}`);
      return { enabled: policy !== undefined, linkPolicy: policy ?? "use" };
    },
    setGlobalResourceLink(entityType, entityId, enabled, linkPolicy, confirmGlobalWrite) {
      globalWrites.push({ entityType, entityId, enabled, linkPolicy, confirmGlobalWrite });
      const key = `${entityType}:${entityId}`;
      if (enabled) globalResourceAccess.set(key, linkPolicy);
      else globalResourceAccess.delete(key);
    },
    listAgents: () => agents.map((agent) => ({ ...agent })),
    isAgentJailed: (agentId) => sandboxed.has(agentId),
    listMemories: () =>
      [...memories.values()].map((memory) => ({
        ...memory,
        access: structuredClone(memory.access),
      })),
    listWorkspaces: () => workspaces.map((workspace) => ({ ...workspace })),
    listSources: () => sources.map((source) => ({ ...source })),
    listProjectSkills: () => [{ name: "project-skill", library: "skills", visibility: "search" }],
    listProjectSourceLinks: () =>
      projectSourceIds.map((sourceId) => ({
        sourceId,
        mutable: true,
        relation: "direct",
      })),
    getProjectDirectSourceIds: () => [...projectSourceIds],
    setProjectSourceIds(projectId, ids) {
      sourceWrites.push({ projectId, sourceIds: [...ids] });
      projectSourceIds.splice(0, projectSourceIds.length, ...ids);
    },
    resolveSources:
      options.resolveSources ??
      ((_agentId, _projectId, _sources, selection) =>
        selection.kind === "automatic"
          ? resolution(["source-1", "mem-source", "ws-source"])
          : resolution(["source-1", "mem-source", "ws-source"])),
    emitUpdated(projectIds, payload) {
      events.push({ projectIds: [...projectIds], payload });
    },
    removeStaleSources: () => {
      const stale = sources.filter((source) => source.availability === "missing");
      removedStaleSources.push(...stale.map((source) => source.id));
      return stale.map((source) => ({
        id: source.id,
        name: source.name,
        reason: source.availabilityReason ?? null,
        since: source.availabilityCheckedAt ?? null,
        projectIds: ["p1"],
      }));
    },
  };
  return {
    deps,
    service: createContextConnectionsService(deps),
    state: {
      setMembershipCalls,
      sourceWrites,
      removedStaleSources,
      resourceWrites,
      linkPolicies,
      globalWrites,
      events,
      memberships,
      memories,
    },
  };
}

describe("context connections service", () => {
  it("paginates project-scoped agent lists and keeps inherited system agents locked", async () => {
    const { service } = makeHarness();
    const first = await service.inspect(
      {
        project: "p1",
        kind: "agents",
        membership: "linked",
        limit: 2,
      },
      { actor: "ui" },
    );

    expect(first.project).toEqual({ id: "p1", name: "Project One", description: "First" });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    const second = await service.inspect(
      {
        project: "p1",
        kind: "agents",
        membership: "linked",
        limit: 2,
        cursor: first.nextCursor!,
      },
      { actor: "ui" },
    );
    const items = [...first.items, ...second.items];
    expect(items.some((item) => item.id === "passthrough")).toBe(false);
    expect(items.find((item) => item.id === "system")).toMatchObject({
      membership: "inherited",
      membershipMutable: false,
    });
  });

  // What the project has and how many there are, so a header can read "3 of 7
  // in project" and keep reading it while the list narrows to a filter, a
  // search or one page. `total` stays the matching rows the cursor pages through.
  it.each([
    ["agents", { linked: 3, all: 4 }, "agent a"],
    ["memory_spaces", { linked: 2, all: 4 }, "public"],
    ["workspaces", { linked: 2, all: 3 }, "global"],
    ["sources", { linked: 1, all: 6 }, "source 2"],
  ] as const)(
    "reports both totals for %s, whatever the filter, the search and the page",
    async (kind, totals, search) => {
      const { service } = makeHarness();
      const ask = (input: { membership?: "linked" | "available" | "all"; query?: string; limit?: number }) =>
        service.inspect({ project: "p1", kind, ...input }, { actor: "ui" });

      const everything = await ask({});
      expect(everything.totals).toEqual(totals);
      expect(everything.total).toBe(totals.all);

      const linked = await ask({ membership: "linked" });
      expect(linked.total).toBe(totals.linked);
      expect(linked.totals).toEqual(totals);

      const available = await ask({ membership: "available" });
      expect(available.total).toBe(totals.all - totals.linked);
      expect(available.totals).toEqual(totals);

      const searched = await ask({ query: search });
      expect(searched.total).toBe(1);
      expect(searched.totals).toEqual(totals);

      const onePage = await ask({ limit: 1 });
      expect(onePage.items).toHaveLength(1);
      expect(onePage.totals).toEqual(totals);
    },
  );

  it("does not offer a jailed agent context it has no tool to reach", async () => {
    // A sandboxed agent's reach is exactly its grants: memory systems through
    // jailReadAccess, workspaces through sandbox_workspace_shares. Sources the
    // PROJECT connects are unreachable from inside the jail -- there is no
    // context_search on the floor -- so advertising them as automatic context
    // describes an agent that does not exist. Found live on mai: a jailed probe
    // agent listed a project Fold source as automatic.
    const { service } = makeHarness({
      sandboxed: ["b"],
      projectSourceIds: ["project-fold"],
      resolveSources(_agentId, _projectId, _sources, selection) {
        return selection.kind === "automatic" ? resolution(["project-fold"]) : resolution([]);
      },
    });

    const preview = await service.preview({ project: "p1", agentId: "b" }, { actor: "ui" });

    expect(preview.automatic).toEqual([]);
    const blocked = preview.unavailable.find((item) => item.sourceId === "project-fold");
    // Reported, not hidden: the operator should see it exists and why the jail
    // cannot use it.
    expect(blocked?.reason).toBe("outside_sandbox");
  });

  it("still offers project context to an agent that is not jailed", async () => {
    const { service } = makeHarness({
      projectSourceIds: ["project-fold"],
      resolveSources(_agentId, _projectId, _sources, selection) {
        return selection.kind === "automatic" ? resolution(["project-fold"]) : resolution([]);
      },
    });
    const preview = await service.preview({ project: "p1", agentId: "main" }, { actor: "ui" });
    expect(preview.automatic.map((item) => item.sourceId)).toEqual(["project-fold"]);
  });

  it("previews only project candidates, applies the shared source cap and explains non-Fold context", async () => {
    const explicitSelections: string[][] = [];
    const { service } = makeHarness({
      sourceLimit: 2,
      projectSourceIds: ["source-1", "source-2", "source-3"],
      includeUnavailableFoldWorkspace: true,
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
    expect(preview.unavailable).toContainEqual(
      expect.objectContaining({
        resources: [{ entityType: "memory", entityId: "unbound" }],
        reason: "missing_fold_binding",
        projectRelations: ["inherited"],
      }),
    );
    expect(preview.unavailable).toContainEqual(
      expect.objectContaining({
        resources: [{ entityType: "memory", entityId: "primary" }],
        reason: "missing_fold_binding",
        projectRelations: [],
      }),
    );
    expect(preview.unavailable).toContainEqual(
      expect.objectContaining({
        resources: [{ entityType: "workspace", entityId: "ws-main" }],
        reason: "missing_fold_binding",
        projectRelations: [],
      }),
    );
    expect(preview.unavailable).not.toContainEqual(
      expect.objectContaining({
        resources: [{ entityType: "workspace", entityId: "ws-unbound" }],
      }),
    );
    expect(preview.unavailable).toContainEqual(
      expect.objectContaining({
        resources: [{ entityType: "workspace", entityId: "ws-source-unavailable" }],
        reason: "fold_source_unavailable",
        projectRelations: ["direct"],
      }),
    );
    const workspaceInspection = await service.inspect(
      {
        project: "p1",
        kind: "workspaces",
        membership: "linked",
      },
      { actor: "ui" },
    );
    expect(workspaceInspection.items).toContainEqual(
      expect.objectContaining({
        id: "ws-source-unavailable",
        binding: "source_unavailable",
      }),
    );
    expect(preview.projectSkills).toEqual([{ name: "project-skill", library: "skills", visibility: "search" }]);
    expect(preview.alwaysAvailable.map((item) => item.provider)).toContain("fts5");
    expect(explicitSelections[0]).not.toContain("unrelated");
  });

  it("refuses a memory space's index as a source edge, and routes the caller to the space by its registry id", async () => {
    // The bypass section 10 closes: a connected memory's index record linked to
    // a project as a plain source, beside the one attach path.
    const { service, state } = makeHarness();
    await expect(
      service.bulkUpdate(
        {
          project: "p1",
          sourceIds: ["mem-source"],
          membershipAction: "ensure",
        },
        { actor: "main", callerAgentId: "main" },
      ),
    ).rejects.toMatchObject({
      code: "validation_failed",
      issues: [
        expect.objectContaining({
          code: "resource_source_derived",
          entityId: "mem-source",
          memoryId: "mem",
          message: expect.stringContaining('kind memory_spaces with memoryIds ["mem"]'),
        }),
      ],
    });
    expect(state.sourceWrites).toHaveLength(0);
  });

  it("fully prevalidates inherited rows and derived sources before writing", async () => {
    const { service, state } = makeHarness();
    await expect(
      service.bulkUpdate(
        {
          project: "p1",
          agentIds: ["system"],
          memoryIds: ["unbound"],
          sourceIds: ["mem-source", "unrelated"],
          membershipAction: "remove",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({
      code: "validation_failed",
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "resource_source_derived" }),
        expect.objectContaining({ code: "source_not_custom" }),
        expect.objectContaining({ code: "system_agent_membership_immutable" }),
        expect.objectContaining({ code: "inherited_membership_immutable" }),
      ]),
    });
    expect(state.setMembershipCalls).toHaveLength(0);
    expect(state.sourceWrites).toHaveLength(0);
  });

  it("lists standalone and instance sources and hides resource-derived bindings", async () => {
    const { service } = makeHarness();

    const inspected = await service.inspect(
      {
        project: "p1",
        kind: "sources",
        membership: "all",
      },
      { actor: "ui" },
    );

    // Ordered by name, so "Deleted project" leads and the instance projects
    // follow. The stale row is LISTED: seeing it and being able to act on it
    // is the whole point of reporting the state rather than filtering on it.
    expect(inspected.items.map((item) => item.id)).toEqual([
      "gone-project",
      "instance-project",
      "instance-project-2",
      "source-1",
      "source-2",
      "source-3",
    ]);
    expect(inspected.items.map((item) => item.id)).not.toContain("mem-source");
    expect(inspected.items.map((item) => item.id)).not.toContain("unrelated");
    // On our own endpoint or not, a Space's index is the Space's.
    expect(inspected.items.map((item) => item.id)).not.toContain("mem-on-instance");

    // #700: the state travels with the row, with the endpoint's own words and
    // the date it went that way, so a person can tell a deleted project from
    // one that simply has not been searched.
    expect(inspected.items[0]).toMatchObject({
      id: "gone-project",
      availability: "missing",
      availabilityReason: "e1e9b993 is not in the endpoint's project list",
      availabilitySince: "2026-08-14T00:00:00.000Z",
      membershipMutable: true,
    });
    // A healthy row says so plainly and carries no reason.
    expect(inspected.items[1]).toMatchObject({ id: "instance-project", availability: "ok" });
    expect(inspected.items[1]).not.toHaveProperty("availabilityReason");
  });

  /** #700. Connecting a source whose Fold project has gone could only put a
   *  404 on every search that included it, so ensure is refused -- while
   *  remove stays open, which is how an operator clears one. */
  it("refuses to connect a source whose Fold project has gone, and still lets it be removed", async () => {
    const { service, state } = makeHarness();

    await expect(
      service.bulkUpdate(
        {
          project: "p1",
          sourceIds: ["gone-project"],
          membershipAction: "ensure",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({
      code: "validation_failed",
      issues: [
        expect.objectContaining({
          code: "source_unavailable",
          message: expect.stringContaining("no longer exists on its Fold endpoint"),
        }),
      ],
    });
    expect(state.sourceWrites).toEqual([]);

    const removed = await service.bulkUpdate(
      {
        project: "p1",
        sourceIds: ["gone-project"],
        membershipAction: "remove",
      },
      { actor: "ui" },
    );
    expect(removed.ok).toBe(true);
  });

  /** #700. The operator-facing clear-out: instance-wide, `missing` only. */
  it("removes every stale source and reports what went", async () => {
    const { service, state } = makeHarness();

    const result = await service.removeStaleSources({ actor: "ui" });

    expect(result.removed).toEqual([
      {
        id: "gone-project",
        name: "Deleted project",
        reason: "e1e9b993 is not in the endpoint's project list",
        since: "2026-08-14T00:00:00.000Z",
        projectIds: ["p1"],
      },
    ]);
    expect(state.removedStaleSources).toEqual(["gone-project"]);
  });

  it("connects a project on this instance's own Fold and still refuses another server's", async () => {
    const { service, state } = makeHarness();

    const result = await service.bulkUpdate(
      {
        project: "p1",
        sourceIds: ["instance-project"],
        membershipAction: "ensure",
      },
      { actor: "ui" },
    );

    expect(result.ok).toBe(true);
    expect(state.sourceWrites).toEqual([{ projectId: "p1", sourceIds: ["source-1", "instance-project"] }]);

    await expect(
      service.bulkUpdate(
        {
          project: "p1",
          sourceIds: ["unrelated"],
          membershipAction: "ensure",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({
      code: "validation_failed",
      issues: [expect.objectContaining({ code: "source_not_custom" })],
    });
  });

  it("lists only standalone Workspaces and rejects owner-managed Workspace IDs", async () => {
    const { service, state } = makeHarness();

    const inspected = await service.inspect(
      {
        project: "p1",
        kind: "workspaces",
        membership: "all",
      },
      { actor: "ui" },
    );

    expect(inspected.items.map((item) => item.id)).toEqual(["ws-global", "ws-unbound", "ws"]);
    expect(inspected.items.map((item) => item.id)).not.toEqual(
      expect.arrayContaining(["ws-agent", "ws-files", "ws-legacy-agent", "ws-memory"]),
    );
    expect(inspected.items).toContainEqual(
      expect.objectContaining({
        id: "ws-unbound",
        binding: "not_attached",
      }),
    );

    await expect(
      service.bulkUpdate(
        {
          project: "p1",
          workspaceIds: ["ws-agent", "ws-files", "ws-legacy-agent", "ws-memory"],
          membershipAction: "ensure",
          linkPolicy: "use",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "agent_workspace_follows_agent", entityId: "ws-agent" }),
        expect.objectContaining({ code: "agent_workspace_follows_agent", entityId: "ws-files" }),
        expect.objectContaining({ code: "agent_workspace_follows_agent", entityId: "ws-legacy-agent" }),
        expect.objectContaining({ code: "workspace_contains_memory_spaces", entityId: "ws-memory" }),
      ]),
    });
    expect(state.resourceWrites).toHaveLength(0);

    const cleanup = await service.bulkUpdate(
      {
        project: "p1",
        workspaceIds: ["ws-agent", "ws-memory"],
        membershipAction: "remove",
      },
      { actor: "heal" },
    );
    expect(cleanup.ok).toBe(true);
    expect(state.resourceWrites).toEqual([
      {
        action: "delete",
        entityType: "workspace",
        entityId: "ws-agent",
        projectId: "p1",
      },
      {
        action: "delete",
        entityType: "workspace",
        entityId: "ws-memory",
        projectId: "p1",
      },
    ]);
  });

  // Creating a memory system and running fold-repair in the test project both
  // failed on mai with `cannot_change_project_default_workspace_link`. The
  // guard is right: it refuses any link on a project's default workspace whose
  // access is not `manage`. The caller never asked for that -- `ensure` fills
  // in `?? "use"` as a floor, sees `manage !== use`, and calls the setter to
  // WEAKEN a link that already satisfied it.
  it("leaves a link that is already stronger than the ensure asks for", async () => {
    const { service, state } = makeHarness();
    state.memberships.set("workspace:ws", ["p1"]);
    state.linkPolicies.set("workspace:ws:p1", "manage");

    await service.bulkUpdate(
      { project: "p1", workspaceIds: ["ws"], membershipAction: "ensure", linkPolicy: "use" },
      { actor: "ui" },
    );

    expect(state.resourceWrites.filter((write) => write.action === "set")).toHaveLength(0);
    expect(state.linkPolicies.get("workspace:ws:p1")).toBe("manage");
  });

  it("still upgrades a weaker link, which is the way this could go wrong", async () => {
    // The inversion: skipping on "already linked" alone would silently stop
    // every upgrade, and an ensure asking for manage must still get it.
    const { service, state } = makeHarness();
    state.memberships.set("workspace:ws", ["p1"]);
    state.linkPolicies.set("workspace:ws:p1", "use");

    await service.bulkUpdate(
      { project: "p1", workspaceIds: ["ws"], membershipAction: "ensure", linkPolicy: "manage" },
      { actor: "ui" },
    );

    expect(state.linkPolicies.get("workspace:ws:p1")).toBe("manage");
  });

  it("requires explicit sandbox confirmation for agent membership", async () => {
    const { service, state } = makeHarness({ sandboxed: ["a"] });
    await expect(
      service.bulkUpdate(
        {
          project: "p1",
          agentIds: ["a"],
          membershipAction: "ensure",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ code: "sandbox_target_confirmation_required" })]),
    });
    expect(state.setMembershipCalls).toHaveLength(0);
  });

  it("enforces the source cap during prevalidation", async () => {
    const { service, state } = makeHarness({ sourceLimit: 2, projectSourceIds: ["source-1", "source-2"] });
    await expect(
      service.bulkUpdate(
        {
          project: "p1",
          sourceIds: ["source-3"],
          membershipAction: "ensure",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({
      issues: [expect.objectContaining({ code: "source_limit_exceeded" })],
    });
    expect(state.sourceWrites).toHaveLength(0);
  });

  it("does not count sources searched only when named against the cap", async () => {
    const { service, state } = makeHarness({
      sourceLimit: 2,
      projectSourceIds: ["source-1", "source-2"],
      namedOnlySourceIds: ["source-2"],
    });
    await service.bulkUpdate({ project: "p1", sourceIds: ["source-3"], membershipAction: "ensure" }, { actor: "ui" });
    expect(state.sourceWrites).not.toHaveLength(0);
  });

  it("still counts automatic sources against the cap", async () => {
    const { service, state } = makeHarness({
      sourceLimit: 1,
      projectSourceIds: ["source-1", "source-2"],
      namedOnlySourceIds: ["source-1"],
    });
    await expect(
      service.bulkUpdate(
        {
          project: "p1",
          sourceIds: ["source-3"],
          membershipAction: "ensure",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({
      issues: [expect.objectContaining({ code: "source_limit_exceeded" })],
    });
    expect(state.sourceWrites).toHaveLength(0);
  });

  it("keeps project removal separate from access and reports later partial failures", async () => {
    const { service, state } = makeHarness({ failMembershipFor: "b" });
    const result = await service.bulkUpdate(
      {
        allCurrentProjects: true,
        agentIds: ["a", "b"],
        membershipAction: "remove",
      },
      { actor: "ui" },
    );

    expect(result.projectIds).toEqual(["default", "p1", "p2"]);
    expect(result.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entityId: "a", status: "updated" }),
        expect.objectContaining({ entityId: "b", status: "failed" }),
      ]),
    );
    expect(result.ok).toBe(false);
    expect(state.events).toHaveLength(1);
  });

  it("stores use/manage policy on project Memory and Workspace connections", async () => {
    const { service, state } = makeHarness();
    const result = await service.bulkUpdate(
      {
        project: "p2",
        memoryIds: ["mem"],
        workspaceIds: ["ws"],
        membershipAction: "ensure",
        linkPolicy: "manage",
      },
      { actor: "ui" },
    );

    expect(result.ok).toBe(true);
    expect(state.resourceWrites).toEqual([
      {
        action: "set",
        entityType: "memory",
        entityId: "mem",
        projectId: "p2",
        linkPolicy: "manage",
      },
      {
        action: "set",
        entityType: "workspace",
        entityId: "ws",
        projectId: "p2",
        linkPolicy: "manage",
      },
    ]);
    expect(result.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entityId: "mem", linkPolicy: "manage", global: false }),
        expect.objectContaining({ entityId: "ws", linkPolicy: "manage", global: false }),
      ]),
    );
  });

  it("requires confirmation for global manage and never scopes primary Memory separately", async () => {
    const { service, state } = makeHarness();
    await expect(
      service.bulkUpdate(
        {
          project: "p1",
          memoryIds: ["mem"],
          membershipAction: "ensure",
          connectionScope: "global",
          linkPolicy: "manage",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ code: "global_write_confirmation_required" })]),
    });

    const result = await service.bulkUpdate(
      {
        project: "p1",
        memoryIds: ["mem"],
        membershipAction: "ensure",
        connectionScope: "global",
        linkPolicy: "manage",
        confirmGlobalWrite: true,
      },
      { actor: "ui" },
    );
    expect(result.results).toContainEqual(
      expect.objectContaining({
        entityId: "mem",
        status: "updated",
        global: true,
        linkPolicy: "manage",
      }),
    );
    expect(state.globalWrites).toEqual([
      {
        entityType: "memory",
        entityId: "mem",
        enabled: true,
        linkPolicy: "manage",
        confirmGlobalWrite: true,
      },
    ]);

    await expect(
      service.bulkUpdate(
        {
          project: "p1",
          memoryIds: ["primary"],
          membershipAction: "ensure",
          connectionScope: "global",
          linkPolicy: "use",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ code: "agent_memory_follows_agent" })]),
    });
  });

  it("supports global shared Workspaces but never scopes canonical agent Workspaces", async () => {
    const { service, state } = makeHarness();
    const result = await service.bulkUpdate(
      {
        project: "p1",
        workspaceIds: ["ws-global"],
        membershipAction: "ensure",
        connectionScope: "global",
        linkPolicy: "use",
      },
      { actor: "ui" },
    );
    expect(result.results).toContainEqual(
      expect.objectContaining({
        entityType: "workspace",
        entityId: "ws-global",
        global: true,
        linkPolicy: "use",
        status: "updated",
      }),
    );
    expect(state.globalWrites).toEqual([
      {
        entityType: "workspace",
        entityId: "ws-global",
        enabled: true,
        linkPolicy: "use",
        confirmGlobalWrite: false,
      },
    ]);
    const inspected = await service.inspect(
      {
        project: "p1",
        kind: "workspaces",
        membership: "linked",
      },
      { actor: "ui" },
    );
    expect(inspected.items).toContainEqual(
      expect.objectContaining({
        id: "ws-global",
        linked: true,
        membership: "inherited",
        membershipMutable: false,
        global: true,
        linkPolicy: "use",
        binding: "not_attached",
      }),
    );

    await expect(
      service.bulkUpdate(
        {
          project: "p1",
          workspaceIds: ["ws-agent"],
          membershipAction: "ensure",
          connectionScope: "global",
          linkPolicy: "use",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ code: "agent_workspace_follows_agent" })]),
    });
  });

  it("keeps direct project Memory and Workspace edges mutable beside global policy", async () => {
    const { service, state } = makeHarness();
    await service.bulkUpdate(
      {
        project: "p1",
        memoryIds: ["mem"],
        membershipAction: "ensure",
        connectionScope: "global",
        linkPolicy: "manage",
        confirmGlobalWrite: true,
      },
      { actor: "ui" },
    );
    await service.bulkUpdate(
      {
        project: "p1",
        workspaceIds: ["ws"],
        membershipAction: "ensure",
        connectionScope: "global",
        linkPolicy: "use",
      },
      { actor: "ui" },
    );

    const memoryBefore = await service.inspect(
      {
        project: "p1",
        kind: "memory_spaces",
        membership: "linked",
        agentId: "main",
      },
      { actor: "ui" },
    );
    expect(memoryBefore.items).toContainEqual(
      expect.objectContaining({
        id: "mem",
        membership: "direct",
        membershipMutable: true,
        linkPolicy: "use",
        globalLinkPolicy: "manage",
        global: true,
        access: expect.objectContaining({
          via: "project",
          read: true,
          write: true,
          search: true,
        }),
      }),
    );
    const workspaceBefore = await service.inspect(
      {
        project: "p1",
        kind: "workspaces",
        membership: "linked",
      },
      { actor: "ui" },
    );
    expect(workspaceBefore.items).toContainEqual(
      expect.objectContaining({
        id: "ws",
        membership: "direct",
        membershipMutable: true,
        linkPolicy: "use",
        globalLinkPolicy: "use",
        global: true,
      }),
    );

    await service.bulkUpdate(
      {
        project: "p1",
        memoryIds: ["mem"],
        workspaceIds: ["ws"],
        membershipAction: "ensure",
        linkPolicy: "manage",
      },
      { actor: "ui" },
    );
    await service.bulkUpdate(
      {
        project: "p1",
        memoryIds: ["mem"],
        membershipAction: "ensure",
        connectionScope: "global",
        linkPolicy: "use",
      },
      { actor: "ui" },
    );
    expect(state.resourceWrites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entityType: "memory", entityId: "mem", linkPolicy: "manage" }),
        expect.objectContaining({ entityType: "workspace", entityId: "ws", linkPolicy: "manage" }),
      ]),
    );

    const asymmetric = await service.inspect(
      {
        project: "p1",
        kind: "memory_spaces",
        membership: "linked",
        agentId: "main",
      },
      { actor: "ui" },
    );
    expect(asymmetric.items).toContainEqual(
      expect.objectContaining({
        id: "mem",
        linkPolicy: "manage",
        globalLinkPolicy: "use",
        access: expect.objectContaining({ via: "project", write: true }),
      }),
    );
    const preview = await service.preview({ project: "p1", agentId: "main" }, { actor: "ui" });
    expect(preview.automatic).toContainEqual(
      expect.objectContaining({
        sourceId: "mem-source",
        via: "memory",
        projectRelation: "direct",
      }),
    );

    await service.bulkUpdate(
      {
        project: "p1",
        memoryIds: ["mem"],
        workspaceIds: ["ws"],
        membershipAction: "remove",
      },
      { actor: "ui" },
    );
    const memoryAfter = await service.inspect(
      {
        project: "p1",
        kind: "memory_spaces",
        membership: "linked",
      },
      { actor: "ui" },
    );
    expect(memoryAfter.items).toContainEqual(
      expect.objectContaining({
        id: "mem",
        membership: "inherited",
        membershipMutable: false,
        linkPolicy: "use",
        global: true,
      }),
    );
    const workspaceAfter = await service.inspect(
      {
        project: "p1",
        kind: "workspaces",
        membership: "linked",
      },
      { actor: "ui" },
    );
    expect(workspaceAfter.items).toContainEqual(
      expect.objectContaining({
        id: "ws",
        membership: "inherited",
        membershipMutable: false,
        linkPolicy: "use",
        global: true,
      }),
    );
  });

  it("rejects projects outside an agent caller's scope", async () => {
    const { service } = makeHarness();
    await expect(
      service.inspect(
        { project: "p2", kind: "agents" },
        {
          actor: "a",
          callerAgentId: "a",
          requireProjectAccess: true,
        },
      ),
    ).rejects.toMatchObject({ code: "project_access_denied" });
  });

  it("returns authoritative project assignments and per-project locks", async () => {
    const { service, deps } = makeHarness({ sandboxed: ["a"] });

    await expect(
      service.entityProjects(
        { kind: "agents", entityId: "a" },
        {
          actor: "ui",
        },
      ),
    ).resolves.toEqual({
      kind: "agents",
      entityId: "a",
      projectIds: ["p1"],
      lockedProjectIds: [],
      membershipMutable: true,
      sandboxed: true,
      owner: null,
    });

    await expect(
      service.entityProjects(
        { kind: "agents", entityId: "system" },
        {
          actor: "ui",
        },
      ),
    ).resolves.toEqual({
      kind: "agents",
      entityId: "system",
      projectIds: ["default", "p1", "p2"],
      lockedProjectIds: ["default", "p1", "p2"],
      membershipMutable: false,
      sandboxed: false,
      owner: null,
    });

    await expect(
      service.entityProjects(
        { kind: "agents", entityId: "main" },
        {
          actor: "ui",
        },
      ),
    ).resolves.toEqual({
      kind: "agents",
      entityId: "main",
      projectIds: ["p1"],
      lockedProjectIds: ["p1"],
      membershipMutable: false,
      sandboxed: false,
      owner: null,
    });

    await deps.setGlobalResourceLink("memory", "mem", true, "use", false);
    await expect(
      service.entityProjects(
        { kind: "memory_spaces", entityId: "mem" },
        {
          actor: "ui",
        },
      ),
    ).resolves.toEqual({
      kind: "memory_spaces",
      entityId: "mem",
      projectIds: ["default", "p1", "p2"],
      lockedProjectIds: ["default", "p2"],
      membershipMutable: true,
      owner: null,
    });

    await deps.setGlobalResourceLink("workspace", "ws-global", true, "use", false);
    await expect(
      service.entityProjects(
        { kind: "workspaces", entityId: "ws-global" },
        {
          actor: "ui",
        },
      ),
    ).resolves.toEqual({
      kind: "workspaces",
      entityId: "ws-global",
      projectIds: ["default", "p1", "p2"],
      lockedProjectIds: ["default", "p1", "p2"],
      membershipMutable: false,
      owner: null,
    });
  });

  it("returns owner-managed resources without a generic project list", async () => {
    const { service } = makeHarness();

    await expect(
      service.entityProjects(
        { kind: "memory_spaces", entityId: "primary" },
        {
          actor: "ui",
        },
      ),
    ).resolves.toEqual({
      kind: "memory_spaces",
      entityId: "primary",
      projectIds: [],
      lockedProjectIds: [],
      membershipMutable: false,
      owner: {
        reason: "agent_memory_follows_agent",
        agentId: "main",
      },
    });

    await expect(
      service.entityProjects(
        { kind: "workspaces", entityId: "ws-agent" },
        {
          actor: "ui",
        },
      ),
    ).resolves.toEqual({
      kind: "workspaces",
      entityId: "ws-agent",
      projectIds: [],
      lockedProjectIds: [],
      membershipMutable: false,
      owner: {
        reason: "agent_workspace_follows_agent",
        agentId: "a",
      },
    });

    await expect(
      service.entityProjects(
        { kind: "workspaces", entityId: "ws-memory" },
        {
          actor: "ui",
        },
      ),
    ).resolves.toEqual({
      kind: "workspaces",
      entityId: "ws-memory",
      projectIds: [],
      lockedProjectIds: [],
      membershipMutable: false,
      owner: {
        reason: "workspace_contains_memory_spaces",
        agentId: null,
        memorySpaceId: "mem",
      },
    });
  });

  it("requires a supported kind and an exact known entity id", async () => {
    const { service } = makeHarness();

    await expect(
      service.entityProjects(
        {
          kind: "sources" as never,
          entityId: "source-1",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({ code: "invalid_entity_kind" });
    await expect(
      service.entityProjects(
        {
          kind: "agents",
          entityId: "missing",
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({ code: "agent_not_found" });
  });
});

describe("an agent links only a Memory Space or Workspace it already reaches (#159)", () => {
  const agent = (id: string) => ({ actor: id, callerAgentId: id, requireProjectAccess: true });
  type Ids = { memoryIds?: string[]; workspaceIds?: string[] };
  const ensure = (project: string, ids: Ids, linkPolicy: "use" | "manage") => ({
    project,
    ...ids,
    membershipAction: "ensure" as const,
    linkPolicy,
  });
  const refusedAs = (code: string, extra: Record<string, unknown> = {}) => ({
    issues: [expect.objectContaining({ code, ...extra })],
  });

  it("refuses an agent linking another project's Workspace or Memory Space by id, and writes nothing", async () => {
    // b belongs to p2 only; ws and mem are linked to p1 only.
    const { service, state } = makeHarness();
    for (const ids of [{ workspaceIds: ["ws"] }, { memoryIds: ["mem"] }]) {
      for (const policy of ["use", "manage"] as const) {
        await expect(service.bulkUpdate(ensure("p2", ids, policy), agent("b"))).rejects.toMatchObject(
          refusedAs("resource_not_reachable", { agentId: "b" }),
        );
      }
    }
    expect(state.resourceWrites).toEqual([]);
  });

  it("lets an agent link what it reaches, at no more than its own access", async () => {
    const { service, state } = makeHarness();
    state.memberships.set("agent:a", ["p1", "p2"]);
    const tooMuch = ensure("p2", { workspaceIds: ["ws"] }, "manage");
    await expect(service.bulkUpdate(tooMuch, agent("a"))).rejects.toMatchObject(
      refusedAs("resource_not_reachable", { entityId: "ws" }),
    );
    expect((await service.bulkUpdate(ensure("p2", { workspaceIds: ["ws"] }, "use"), agent("a"))).ok).toBe(true);
    state.linkPolicies.set("workspace:ws:p1", "manage");
    expect((await service.bulkUpdate(ensure("p2", { workspaceIds: ["ws"] }, "manage"), agent("a"))).ok).toBe(true);
    expect(state.linkPolicies.get("workspace:ws:p2")).toBe("manage");
  });

  it("refuses an agent raising its own project's use link to manage", async () => {
    const { service, state } = makeHarness();
    const raise = ensure("p1", { workspaceIds: ["ws"] }, "manage");
    await expect(service.bulkUpdate(raise, agent("a"))).rejects.toMatchObject(refusedAs("resource_not_reachable"));
    expect(state.linkPolicies.get("workspace:ws:p1")).toBeUndefined();
  });

  it("counts a global link as reach", async () => {
    const { service, deps } = makeHarness();
    await deps.setGlobalResourceLink("workspace", "ws", true, "use", false);
    expect((await service.bulkUpdate(ensure("p2", { workspaceIds: ["ws"] }, "use"), agent("b"))).ok).toBe(true);
  });

  it("still lets the operator's page link any of them", async () => {
    const { service, state } = makeHarness();
    const both = ensure("p2", { workspaceIds: ["ws"], memoryIds: ["mem"] }, "manage");
    expect((await service.bulkUpdate(both, { actor: "ui" })).ok).toBe(true);
    expect(state.linkPolicies.get("workspace:ws:p2")).toBe("manage");
  });
});

describe("context connections adapters", () => {
  it("makes the tool available to every regular active agent", () => {
    expect(TOOLS_ANY_ACTIVE).toContain("context_connections");
  });

  it("serves the five RPC methods and preserves structured validation errors", async () => {
    const entityProjectCalls: unknown[] = [];
    const service = {
      entityProjects: async (input: unknown, context: unknown) => {
        entityProjectCalls.push({ input, context });
        return { kind: "agents", entityId: "a", projectIds: ["p1"] };
      },
      inspect: async () => {
        throw new ContextConnectionsError("validation_failed", "No", [{ code: "confirm", message: "Confirm" }]);
      },
      preview: async () => ({}),
      bulkUpdate: async () => ({}),
    } as unknown as ContextConnectionsService;
    rpcServiceHolder.current = service;
    const handlers = new Map(Object.entries(contextConnectionsHandlers));

    expect([...handlers.keys()]).toEqual([
      "context_connections.inspect",
      "context_connections.entity_projects",
      "context_connections.preview",
      "context_connections.bulk_update",
      "context_connections.inheritance_update",
    ]);
    let response: { ok: boolean; payload: any } | undefined;
    await handlers.get("context_connections.inspect")!({
      params: { project: "p1", kind: "agents" },
      respond(ok: boolean, payload: any) {
        response = { ok, payload };
      },
    } as any);
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "validation_failed",
        message: "No",
        issues: [{ code: "confirm", message: "Confirm" }],
      },
    });
    response = undefined;
    await handlers.get("context_connections.entity_projects")!({
      params: { kind: "agents", entityId: "a" },
      respond(ok: boolean, payload: any) {
        response = { ok, payload };
      },
    } as any);
    expect(response).toEqual({
      ok: true,
      payload: { kind: "agents", entityId: "a", projectIds: ["p1"] },
    });
    expect(entityProjectCalls).toEqual([
      {
        input: { kind: "agents", entityId: "a" },
        context: { actor: "ui" },
      },
    ]);
    response = undefined;
    await handlers.get("context_connections.entity_projects")!({
      params: { kind: "agents" },
      respond(ok: boolean, payload: any) {
        response = { ok, payload };
      },
    } as any);
    expect(response).toEqual({
      ok: false,
      payload: { error: "entity_id_required", message: "entityId is required" },
    });
    expect(entityProjectCalls).toHaveLength(1);
    response = undefined;
    await handlers.get("context_connections.bulk_update")!({
      params: { project: "p1", accessPreset: "use_for_work" },
      respond(ok: boolean, payload: any) {
        response = { ok, payload };
      },
    } as any);
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "memory_acl_update_not_supported",
        message: "Context connections manages project/global policy only. Use Memory admin for legacy ACL maintenance.",
      },
    });
  });

  it("defaults the tool to the current project and maps connection policy fields", async () => {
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
      link_policy: "manage",
      connection_scope: "project",
      // Retired compatibility input is ignored rather than creating a new
      // arbitrary agent-to-memory relationship.
      access_preset: "use_for_context",
    });

    expect(result.isError).toBeUndefined();
    expect(calls[0]).toMatchObject({
      input: {
        agentIds: ["a"],
        memoryIds: ["mem"],
        membershipAction: "ensure",
        linkPolicy: "manage",
        connectionScope: "project",
        confirmGlobalWrite: false,
      },
      context: {
        currentProjectId: "p1",
        callerAgentId: "main",
        requireProjectAccess: true,
      },
    });
  });

  it("documents and preserves custom-source validation for agent mutations", async () => {
    const service = {
      inspect: async () => ({}),
      preview: async () => ({}),
      bulkUpdate: async () => {
        throw new ContextConnectionsError("validation_failed", "Invalid source selection.", [
          {
            code: "resource_source_derived",
            message: "Source fold:memory is managed through its Memory Space.",
            entityType: "source",
            entityId: "fold:memory",
          },
        ]);
      },
    } as unknown as ContextConnectionsService;
    const tool = createContextConnectionsTool("main", "session", service, () => "p1");

    expect(tool.description).toContain("this instance's own Fold projects and any added with fold_sources");
    expect(tool.parameters.properties.source_ids.description).toContain(
      "this instance's own Fold projects, and sources added with fold_sources",
    );
    expect(tool.parameters.properties.source_ids.description).toContain(
      "projects on a Fold server this instance does not register, are rejected",
    );
    const result = await tool.execute("call", {
      action: "bulk_update",
      source_ids: ["fold:memory"],
      membership_action: "ensure",
    });
    const payload = JSON.parse(result.content[0]!.text);
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({
      error: "validation_failed",
      issues: [expect.objectContaining({ code: "resource_source_derived" })],
    });
  });

  it.each(["", "passthrough"])("fails closed for agent-tool caller identity %j", async (caller) => {
    let called = false;
    const service = {
      entityProjects: async () => {
        called = true;
        return {} as never;
      },
      inspect: async () => {
        called = true;
        return {} as never;
      },
      preview: async () => {
        called = true;
        return {} as never;
      },
      bulkUpdate: async () => {
        called = true;
        return {} as never;
      },
      removeStaleSources: async () => {
        called = true;
        return {} as never;
      },
      inheritanceUpdate: async () => {
        called = true;
        return {} as never;
      },
    } as ContextConnectionsService;
    const tool = createContextConnectionsTool(caller, "session", service, () => "p1");
    const result = await tool.execute("call", { action: "inspect", kind: "agents" });
    const payload = JSON.parse(result.content[0]!.text);
    expect(result.isError).toBe(true);
    expect(payload.error).toMatch(/caller_identity_required|passthrough_agent_not_manageable/);
    expect(called).toBe(false);
  });
});

/**
 * The prompt-visible surface of `context_connections` (chunk 20 pins,
 * 2026-08-30). Every byte here is sent to a model on every turn the tool is
 * visible, so the move must not change one of them. A failure that is a
 * deliberate wording change is fixed by updating the numbers in its own commit,
 * flagged, never inside a move.
 */
describe("context connections tool surface", () => {
  const tool = createContextConnectionsTool(
    "main",
    "session",
    {
      inspect: async () => ({}),
      preview: async () => ({}),
      bulkUpdate: async () => ({}),
      entityProjects: async () => ({}),
    } as unknown as ContextConnectionsService,
    () => "p1",
  );

  it("pins the tool identity and the prompt-visible byte counts", () => {
    expect(tool.name).toBe("context_connections");
    expect(tool.label).toBe("Context Connections");
    // 1115 -> 1205 and 2143 -> 2232 when kind:sources grew to cover this
    // instance's own Fold projects (fold-sources lane, 2026-09-03).
    // 1205 -> 1604 and 2232 -> 2247 when sources gained an availability state
    // and the remove_stale action that clears the missing ones (#700).
    // 1604 -> 2347 and 2247 -> 2923 when projects gained parents: from_project
    // rows in inspect and the inheritance_update action with its four
    // parameters (private-repo/1p/plans/projects/sections/07-project-parents.md C8).
    // 2347 -> 2615 and 2923 -> 3196 when a connection gained a
    // search mode (searched only when named) and inheritance_update its
    // search_mode parameter (Frank, 2026-11-18).
    // 2615 -> 2721 when inspect named the project above that set a row named
    // (searchModeFrom) and a repository space started named (Frank, 2026-11-20).
    // 2721 -> 2499 on 2026-12-01 (D-1201 F13): trimmed three redundant clauses
    // (legacy per-agent links note, inherited_access value list already on the
    // parameter, and search_mode named explanation repeated from context_search).
    expect(Buffer.byteLength(tool.description, "utf8")).toBe(2499);
    expect(Buffer.byteLength(JSON.stringify(tool.parameters), "utf8")).toBe(3196);
  });

  it("pins the parameter surface: names, order, enums and required", () => {
    expect(Object.keys(tool.parameters.properties)).toEqual([
      "action",
      "project",
      "kind",
      "membership",
      "query",
      "cursor",
      "limit",
      "agent_id",
      "all_current_projects",
      "agent_ids",
      "memory_ids",
      "workspace_ids",
      "source_ids",
      "membership_action",
      "link_policy",
      "connection_scope",
      "confirm_global_write",
      "confirm_sandbox_targets",
      "item_type",
      "item_id",
      "pass_on",
      "inherited_access",
      "search_mode",
    ]);
    expect(tool.parameters.required).toEqual(["action"]);
    expect(tool.parameters.properties.action.enum).toEqual([
      "inspect",
      "preview",
      "bulk_update",
      "inheritance_update",
      "unmanaged",
      "remove_stale",
    ]);
    expect(tool.parameters.properties.kind.enum).toEqual(["agents", "memory_spaces", "workspaces", "sources"]);
    expect(tool.parameters.properties.membership.enum).toEqual(["linked", "available", "all"]);
    expect(tool.parameters.properties.membership_action.enum).toEqual(["ensure", "remove"]);
    expect(tool.parameters.properties.link_policy.enum).toEqual(["use", "manage"]);
    expect(tool.parameters.properties.connection_scope.enum).toEqual(["project", "global"]);
  });

  it("slims a preview: no resolver, and project skills capped at twenty", async () => {
    const projectSkills = Array.from({ length: 25 }, (_, index) => ({
      name: `skill-${index}`,
      library: "project",
      visibility: "enabled",
    }));
    const service = {
      inspect: async () => ({}),
      bulkUpdate: async () => ({}),
      preview: async () => ({
        project: { id: "p1", name: "P", description: null },
        automatic: [],
        onDemand: [],
        unavailable: [],
        resolver: { automatic: { allowedSourceIds: ["fold:secret"] }, explicit: {} },
        projectSkills,
      }),
    } as unknown as ContextConnectionsService;
    const previewTool = createContextConnectionsTool("main", "session", service, () => "p1");
    const payload = JSON.parse((await previewTool.execute("call", { action: "preview" })).content[0]!.text);

    expect(payload.resolver).toBeUndefined();
    expect(payload.projectSkills).toMatchObject({ count: 25, truncated: true });
    expect(payload.projectSkills.items).toHaveLength(20);
    expect(payload.projectSkills.items[0]).toEqual({
      name: "skill-0",
      library: "project",
      visibility: "enabled",
    });
    expect(payload.project).toEqual({ id: "p1", name: "P", description: null });
  });

  it("reports an unknown action and an unexpected failure without leaking a stack", async () => {
    const unknown = JSON.parse((await tool.execute("call", { action: "nope" })).content[0]!.text);
    expect(unknown).toMatchObject({ ok: false, error: "invalid_action" });

    const throwing = createContextConnectionsTool(
      "main",
      "session",
      {
        inspect: async () => {
          throw new TypeError("reading 'id' of undefined");
        },
        preview: async () => ({}),
        bulkUpdate: async () => ({}),
      } as unknown as ContextConnectionsService,
      () => "p1",
    );
    const result = await throwing.execute("call", { action: "inspect", kind: "agents" });
    const payload = JSON.parse(result.content[0]!.text);
    expect(result.isError).toBe(true);
    expect(payload).toEqual({
      ok: false,
      error: "context_connections_failed",
      message: "reading 'id' of undefined",
    });
  });

  it("gates the unmanaged listing on a resource kind it can answer for", async () => {
    const payload = JSON.parse((await tool.execute("call", { action: "unmanaged", kind: "agents" })).content[0]!.text);
    expect(payload).toMatchObject({
      ok: false,
      error: "invalid_kind",
      message: "Use kind:workspaces or kind:memory_spaces.",
    });
  });
});

/**
 * The membership arithmetic for the sources this instance's own Fold supplies,
 * read through the tool an agent actually calls.
 *
 * `setProjectSourceIds` REPLACES a project's source list, so the set handed to
 * it has to carry every link that should survive the call. It was assembled
 * from the links whose source is `custom`, which was the whole connectable
 * universe until instance-Fold projects joined it. With them in the list and
 * out of that set, a remove had nothing to remove and reported it as no change,
 * and an ensure rebuilt the list without them. Both were read live on mai
 * against f3152c231 (shakedown rows 3c and 3d): `fold:proof-644` could be
 * linked and never unlinked, and linking `fold:agent-387` dropped it silently.
 */
describe("context_connections instance-Fold source membership", () => {
  function toolFor(harness: Harness) {
    return createContextConnectionsTool("main", "session", harness.service, () => "p1");
  }

  function body(result: { content: Array<{ text: string }> }): Record<string, unknown> {
    return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  }

  async function linkedSourceIds(tool: ReturnType<typeof createContextConnectionsTool>): Promise<string[]> {
    const inspected = body(
      await tool.execute("call", { action: "inspect", kind: "sources", membership: "linked" }),
    ) as { items: Array<{ id: string }> };
    return inspected.items.map((item) => item.id);
  }

  it("unlinks an instance-Fold source and says it changed", async () => {
    const harness = makeHarness({ projectSourceIds: ["source-1", "instance-project"] });
    const tool = toolFor(harness);
    expect(await linkedSourceIds(tool)).toEqual(["instance-project", "source-1"]);

    const result = body(
      await tool.execute("call", {
        action: "bulk_update",
        source_ids: ["instance-project"],
        membership_action: "remove",
      }),
    );

    expect(result).toMatchObject({
      summary: { total: 1, updated: 1, unchanged: 0, failed: 0 },
      results: [expect.objectContaining({ entityId: "instance-project", status: "updated" })],
    });
    // The write, and then the same reading the verifier took afterwards.
    expect(harness.state.sourceWrites).toEqual([{ projectId: "p1", sourceIds: ["source-1"] }]);
    expect(await linkedSourceIds(tool)).toEqual(["source-1"]);
  });

  it("keeps an instance-Fold source linked when a second one is linked", async () => {
    const harness = makeHarness({ projectSourceIds: ["source-1", "instance-project"] });
    const tool = toolFor(harness);

    const result = body(
      await tool.execute("call", {
        action: "bulk_update",
        source_ids: ["instance-project-2"],
        membership_action: "ensure",
      }),
    );

    expect(result).toMatchObject({
      summary: { total: 1, updated: 1, unchanged: 0, failed: 0 },
    });
    expect(harness.state.sourceWrites).toEqual([
      { projectId: "p1", sourceIds: ["source-1", "instance-project", "instance-project-2"] },
    ]);
    expect(await linkedSourceIds(tool)).toEqual(["instance-project", "instance-project-2", "source-1"]);
  });

  it("counts linked instance-Fold sources against the project cap", async () => {
    const harness = makeHarness({
      sourceLimit: 2,
      projectSourceIds: ["source-1", "instance-project"],
    });
    const tool = toolFor(harness);

    const result = body(
      await tool.execute("call", {
        action: "bulk_update",
        source_ids: ["instance-project-2"],
        membership_action: "ensure",
      }),
    );

    expect(result).toMatchObject({
      error: "validation_failed",
      issues: [expect.objectContaining({ code: "source_limit_exceeded" })],
    });
    expect(harness.state.sourceWrites).toHaveLength(0);
  });

  /** Ownership beats membership, on our own endpoint as much as anywhere else
   *  (issue #688): a Memory Space's index is managed through the Space. */
  it("still refuses a Memory Space's index that sits on this instance's own Fold", async () => {
    const harness = makeHarness({ projectSourceIds: ["source-1", "instance-project"] });
    const tool = toolFor(harness);

    const result = body(
      await tool.execute("call", {
        action: "bulk_update",
        source_ids: ["mem-on-instance"],
        membership_action: "ensure",
      }),
    );

    expect(result).toMatchObject({
      error: "validation_failed",
      issues: [expect.objectContaining({ code: "resource_source_derived" })],
    });
    expect(harness.state.sourceWrites).toHaveLength(0);
    expect(await linkedSourceIds(tool)).toEqual(["instance-project", "source-1"]);
  });
});

describe("a memory connected from an account, through context_connections", () => {
  it("refuses an agent's change of its places, naming memory_accounts and the Memories page as the way", async () => {
    const { service, state } = makeHarness({ withConnectedMemory: true });
    for (const input of [
      { project: "p1", memoryIds: ["conn"], membershipAction: "ensure" as const, linkPolicy: "use" as const },
      { project: "p1", memoryIds: ["conn"], membershipAction: "remove" as const },
      {
        project: "p1",
        memoryIds: ["conn"],
        membershipAction: "ensure" as const,
        linkPolicy: "use" as const,
        connectionScope: "global" as const,
      },
    ]) {
      await expect(service.bulkUpdate(input, { actor: "main", callerAgentId: "main" })).rejects.toMatchObject({
        code: "validation_failed",
        issues: [
          expect.objectContaining({
            code: "connected_memory_owner_only",
            memoryId: "conn",
            message: expect.stringMatching(/Memories page.*memory_accounts action=update source="conn"/),
          }),
        ],
      });
    }
    expect(state.resourceWrites).toHaveLength(0);
    expect(state.globalWrites).toHaveLength(0);
  });

  it("refuses an agent's change of how a project searches it", async () => {
    const { service } = makeHarness({ withConnectedMemory: true });
    await expect(
      service.inheritanceUpdate(
        { project: "p1", itemType: "memory", itemId: "conn", searchMode: "named" },
        { actor: "a", callerAgentId: "a" },
      ),
    ).rejects.toMatchObject({ code: "connected_memory_owner_only" });
  });

  it("takes the operator's change on the pages", async () => {
    const { service, state } = makeHarness({ withConnectedMemory: true });
    await service.bulkUpdate(
      { project: "p1", memoryIds: ["conn"], membershipAction: "ensure", linkPolicy: "use" },
      { actor: "ui" },
    );
    expect(state.resourceWrites).toEqual([
      expect.objectContaining({ action: "set", entityType: "memory", entityId: "conn", projectId: "p1" }),
    ]);
  });

  it("answers an attach refusal with the attach path's own code, not a generic one", async () => {
    const refusal = Object.assign(new Error("The account holds Viewer on that space at Fold."), {
      code: "memory_level_too_low",
    });
    const { service } = makeHarness({ refuseResourceWrite: refusal, withConnectedMemory: true });
    const result = await service.bulkUpdate(
      { project: "p1", memoryIds: ["conn"], membershipAction: "ensure", linkPolicy: "manage" },
      { actor: "ui" },
    );
    expect(result.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entityId: "conn", status: "failed", code: "memory_level_too_low" }),
      ]),
    );
  });
});

/**
 * Security review of lane H, H1: the seeded harness agents are members of every
 * project with `use` links, and membership alone used to be the right to change
 * a project's connections. Through the tool a harness session is served, a
 * harness agent reads them as any member does and changes them only where it
 * holds a `manage` link.
 */
describe("a harness agent in every project, through context_connections", () => {
  const everyProject = (access: "use" | "manage") => ({ default: access, p1: access, p2: access });
  const payload = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0]!.text);

  it("cannot change who is in a project, what it passes on, or remove sources instance-wide", async () => {
    const { service, state } = makeHarness({ harnessLinks: { claude: everyProject("use") } });
    const tool = createContextConnectionsTool("claude", "agent:claude:acp:one", service, () => "p1");

    const one = payload(
      await tool.execute("c1", { action: "bulk_update", project: "p1", agent_ids: ["a"], membership_action: "remove" }),
    );
    expect(one).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "project_access_denied", projectId: "p1" })]),
    });
    const every = payload(
      await tool.execute("c2", {
        action: "bulk_update",
        all_current_projects: true,
        agent_ids: ["a"],
        membership_action: "remove",
      }),
    );
    expect(every).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "project_access_denied" })]),
    });
    const added = payload(
      await tool.execute("c3", { action: "bulk_update", project: "p2", agent_ids: ["a"], membership_action: "ensure" }),
    );
    expect(added).toMatchObject({ ok: false });
    expect(state.setMembershipCalls).toEqual([]);
    expect(state.memberships.get("agent:a")).toEqual(["p1"]);

    const inherit = payload(
      await tool.execute("c4", {
        action: "inheritance_update",
        project: "p1",
        item_type: "memory",
        item_id: "mem",
        pass_on: false,
      }),
    );
    expect(inherit).toMatchObject({ ok: false, error: "project_access_denied" });
    const stale = payload(await tool.execute("c5", { action: "remove_stale", kind: "sources" }));
    expect(stale).toMatchObject({ ok: false, error: "project_access_denied" });
    expect(state.removedStaleSources).toEqual([]);
  });

  it("still reads a project it is in", async () => {
    const { service } = makeHarness({ harnessLinks: { claude: everyProject("use") } });
    const tool = createContextConnectionsTool("claude", "agent:claude:acp:one", service, () => "p1");
    const inspect = await tool.execute("c1", { action: "inspect", kind: "agents" });
    expect(inspect.isError).not.toBe(true);
  });

  it("changes a project it holds a manage link to, and no other", async () => {
    const { service, state } = makeHarness({ harnessLinks: { claude: { default: "use", p1: "manage", p2: "use" } } });
    const tool = createContextConnectionsTool("claude", "agent:claude:acp:one", service, () => "p1");
    const allowed = payload(
      await tool.execute("c1", { action: "bulk_update", project: "p1", agent_ids: ["a"], membership_action: "remove" }),
    );
    expect(allowed.ok).not.toBe(false);
    expect(state.setMembershipCalls).toEqual([expect.objectContaining({ entityType: "agent", entityId: "a" })]);
    const refused = payload(
      await tool.execute("c2", { action: "bulk_update", project: "p2", agent_ids: ["b"], membership_action: "remove" }),
    );
    expect(refused).toMatchObject({ ok: false });
  });

  /**
   * Security re-read of lane H (22 Nov 2026): a global link reaches every project, and the global form of
   * bulk_update checked only the one project the call names, so a manage link to that one was enough.
   */
  it("links a shared resource to every project only with a manage link to every project", async () => {
    const global = {
      action: "bulk_update",
      project: "p1",
      memory_ids: ["mem"],
      membership_action: "ensure",
      connection_scope: "global",
      link_policy: "use",
    };
    const { service, state } = makeHarness({ harnessLinks: { claude: { default: "use", p1: "manage", p2: "use" } } });
    const tool = createContextConnectionsTool("claude", "agent:claude:acp:one", service, () => "p1");
    const refused = payload(await tool.execute("c1", global));
    expect(refused).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([expect.objectContaining({ code: "project_access_denied", projectId: "p2" })]),
    });
    expect(state.globalWrites).toEqual([]);

    const everywhere = makeHarness({ harnessLinks: { claude: everyProject("manage") } });
    const allowed = payload(
      await createContextConnectionsTool("claude", "agent:claude:acp:one", everywhere.service, () => "p1").execute(
        "c2",
        global,
      ),
    );
    expect(allowed.ok).not.toBe(false);
    expect(everywhere.state.globalWrites).toEqual([
      expect.objectContaining({ entityType: "memory", entityId: "mem", enabled: true }),
    ]);
  });

  it("CONTROL: an ordinary member still changes its project as before", async () => {
    const { service, state } = makeHarness({ harnessLinks: { claude: everyProject("use") } });
    const tool = createContextConnectionsTool("main", "agent:main:main", service, () => "p1");
    const result = payload(
      await tool.execute("c1", { action: "bulk_update", project: "p1", agent_ids: ["a"], membership_action: "remove" }),
    );
    expect(result.ok).not.toBe(false);
    expect(state.setMembershipCalls).toHaveLength(1);
  });
});
