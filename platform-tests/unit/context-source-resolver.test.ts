import { describe, expect, it } from "vitest";

import {
  resolveEffectiveContextSources,
  sourceKindManageableAsProjectConnection,
  sourceManageableAsProjectConnection,
  type ContextSourceMemoryBinding,
  type ContextSourceWorkspaceBinding,
  type EffectiveContextProjectScope,
} from "../../runtime/src/knowledge/context-source-resolver.js";

const sources = [
  { id: "fold:primary", type: "fold" },
  { id: "fold:global", type: "fold" },
  { id: "fold:project", type: "fold" },
  { id: "fold:legacy", type: "fold" },
  { id: "fold:workspace", type: "fold" },
  { id: "fold:ordinary", type: "fold" },
  { id: "fold:unconnected", type: "fold" },
];

function scope(...sourceIds: string[]): EffectiveContextProjectScope {
  return {
    projectId: "project-a",
    projectSources: sourceIds.map((sourceId) => ({ sourceId, relation: "direct" })),
  };
}

function memory(
  sourceId: string,
  overrides: Partial<ContextSourceMemoryBinding> = {},
): ContextSourceMemoryBinding {
  return {
    sourceId,
    memoryId: `${sourceId}-memory`,
    projectRelation: "direct",
    global: false,
    readAccess: true,
    writeAccess: false,
    searchAccess: true,
    primaryOwner: false,
    legacyNamedOverlay: false,
    legacyOwnerOverlay: false,
    ownerScoped: false,
    publicAudience: false,
    priority: 2,
    ...overrides,
  };
}

function workspace(
  sourceId: string,
  overrides: Partial<ContextSourceWorkspaceBinding> = {},
): ContextSourceWorkspaceBinding {
  return {
    sourceId,
    workspaceId: `${sourceId}-workspace`,
    projectRelation: "direct",
    global: false,
    readAccess: true,
    writeAccess: false,
    owner: false,
    priority: 2,
    ...overrides,
  };
}

describe("effective context source resolver", () => {
  it("orders automatic Memory sources before ordinary and Workspace sources", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope("fold:ordinary"),
      memoryBindings: [
        memory("fold:project"),
        memory("fold:global", { projectRelation: null, global: true, priority: 1 }),
        memory("fold:primary", { projectRelation: null, primaryOwner: true, priority: 0 }),
      ],
      workspaceBindings: [workspace("fold:workspace")],
      selection: { kind: "automatic" },
    });

    expect(result.allowedSourceIds).toEqual([
      "fold:primary",
      "fold:global",
      "fold:project",
      "fold:ordinary",
      "fold:workspace",
    ]);
  });

  it("keeps primary, global, legacy direct and canonical Workspace scope without a project", () => {
    const result = resolveEffectiveContextSources({
      sources,
      memoryBindings: [
        memory("fold:primary", { projectRelation: null, primaryOwner: true, priority: 0 }),
        memory("fold:global", { projectRelation: null, global: true, priority: 1 }),
        memory("fold:legacy", {
          projectRelation: null,
          legacyOwnerOverlay: true,
          priority: 3,
        }),
        memory("fold:project", {
          projectRelation: null,
          readAccess: false,
          searchAccess: false,
        }),
      ],
      workspaceBindings: [
        workspace("fold:workspace", {
          projectRelation: null,
          owner: true,
          readAccess: true,
          writeAccess: true,
          priority: 0,
        }),
      ],
      selection: { kind: "automatic" },
    });

    expect(result.allowedSourceIds).toEqual([
      "fold:primary",
      "fold:global",
      "fold:legacy",
      "fold:workspace",
    ]);
    expect(result.allowedSourceIds).not.toContain("fold:project");
    expect(result.allowedSourceIds).not.toContain("fold:ordinary");
  });

  // "Ownership also beats membership: an agent's primary Memory Space and
  // canonical Workspace follow that agent" (docs/technical/subsystems/projects.md).
  // A legacy engram carries its owner in access.json rather than in
  // `space_kind`, so membership alone used to hand it to every project agent.
  it("keeps an owned Memory Space out of another agent's automatic set", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope("fold:project"),
      memoryBindings: [memory("fold:project", { ownerScoped: true })],
      workspaceBindings: [],
      selection: { kind: "automatic" },
    });

    expect(result.allowedSourceIds).toEqual([]);
    expect(result.rejected).toEqual([
      { sourceId: "fold:project", reason: "memory_owned_by_another_agent", projectRelations: ["direct"] },
    ]);
  });

  it("keeps that Space explicitly selectable by name", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope("fold:project"),
      memoryBindings: [memory("fold:project", { ownerScoped: true })],
      workspaceBindings: [],
      selection: { kind: "explicit", sourceIds: ["fold:project"] },
    });

    expect(result.allowedSourceIds).toEqual(["fold:project"]);
    expect(result.rejected).toEqual([]);
  });

  it("keeps it automatic for its own owner, and for a named grant or a public audience", () => {
    for (const overrides of [
      { ownerScoped: true, legacyOwnerOverlay: true },
      { ownerScoped: true, primaryOwner: true },
      { ownerScoped: true, legacyNamedOverlay: true },
      { ownerScoped: true, publicAudience: true },
      { ownerScoped: true, global: true },
    ]) {
      const result = resolveEffectiveContextSources({
        sources,
        projectScope: scope("fold:project"),
        memoryBindings: [memory("fold:project", overrides)],
        workspaceBindings: [],
        selection: { kind: "automatic" },
      });

      expect(result.allowedSourceIds, JSON.stringify(overrides)).toEqual(["fold:project"]);
    }
  });

  it("fails closed for project-only and ordinary sources without matching scope", () => {
    const result = resolveEffectiveContextSources({
      sources,
      memoryBindings: [memory("fold:project", {
        projectRelation: null,
        readAccess: false,
        searchAccess: false,
      })],
      workspaceBindings: [],
      selection: {
        kind: "explicit",
        sourceIds: ["fold:project", "fold:ordinary"],
      },
    });
    expect(result.rejected.map((entry) => entry.reason)).toEqual([
      "memory_not_in_project",
      "source_not_connected_to_project",
    ]);
  });

  it("requires read for explicit Memory selection and search for automatic selection", () => {
    const explicit = resolveEffectiveContextSources({
      sources,
      projectScope: scope(),
      memoryBindings: [memory("fold:project", { readAccess: true, searchAccess: false })],
      workspaceBindings: [],
      selection: { kind: "explicit", sourceIds: ["fold:project"] },
    });
    expect(explicit.allowedSourceIds).toEqual(["fold:project"]);

    const automatic = resolveEffectiveContextSources({
      sources,
      projectScope: scope(),
      memoryBindings: [memory("fold:project", { readAccess: true, searchAccess: false })],
      workspaceBindings: [],
      selection: { kind: "automatic" },
    });
    expect(automatic.allowedSourceIds).toEqual([]);
  });

  it("does not make a registered ordinary source global", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope(),
      memoryBindings: [],
      workspaceBindings: [],
      selection: { kind: "explicit", sourceIds: ["fold:ordinary"] },
    });
    expect(result.rejected[0]?.reason).toBe("source_not_connected_to_project");
  });

  it("hides resource-backed sources from standalone source management", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope(),
      memoryBindings: [memory("fold:project")],
      workspaceBindings: [workspace("fold:workspace")],
      selection: { kind: "management-visible" },
    });
    expect(result.allowedSourceIds).toEqual([
      "fold:primary",
      "fold:global",
      "fold:legacy",
      "fold:ordinary",
      "fold:unconnected",
    ]);
    expect(result.rejected.map((entry) => entry.reason)).toEqual([
      "resource_source_derived",
      "resource_source_derived",
    ]);
  });

  /**
   * Which registered sources a project may list and connect. Three kinds reach
   * this branch: added by hand, a project on one of this instance's own Fold
   * endpoints, and a row discovered on an endpoint the instance no longer
   * registers. Only the last is refused, and the reason names it as such rather
   * than as a missing connection.
   */
  it("offers hand-added and instance sources to management and refuses the rest", () => {
    const result = resolveEffectiveContextSources({
      sources: [
        { id: "fold:added", type: "fold", custom: true, instanceEndpoint: false },
        { id: "fold:on-this-instance", type: "fold", custom: false, instanceEndpoint: true },
        { id: "fold:elsewhere", type: "fold", custom: false, instanceEndpoint: false },
      ],
      projectScope: scope("fold:on-this-instance"),
      memoryBindings: [],
      workspaceBindings: [],
      selection: { kind: "management-visible" },
    });

    expect(result.allowedSourceIds).toEqual(["fold:added", "fold:on-this-instance"]);
    expect(result.provenance["fold:added"]).toEqual({
      via: "management_catalogue",
      projectRelation: null,
    });
    // Connected, and still described by what it is: the relation says connected.
    expect(result.provenance["fold:on-this-instance"]).toEqual({
      via: "instance_catalogue",
      projectRelation: "direct",
    });
    expect(result.rejected).toEqual([
      { sourceId: "fold:elsewhere", reason: "source_not_manageable", projectRelations: [] },
    ]);
  });

  /** A source with no classification is treated as hand-added, which is what
   *  every caller that predates the instance-endpoint fact was passing. */
  it("treats an unclassified source as hand-added", () => {
    const result = resolveEffectiveContextSources({
      sources: [{ id: "fold:ordinary", type: "fold" }],
      projectScope: scope(),
      memoryBindings: [],
      workspaceBindings: [],
      selection: { kind: "management-visible" },
    });

    expect(result.allowedSourceIds).toEqual(["fold:ordinary"]);
    expect(sourceManageableAsProjectConnection({ id: "fold:ordinary", type: "fold" })).toBe(true);
  });

  /** #700. A source whose Fold project the availability sweep found MISSING
   *  cannot be connected, whatever kind it is: every search that included it
   *  could only 404. The refusal is its own reason, so the message can say
   *  which of the two things went wrong. */
  it("refuses a source whose Fold project has gone", () => {
    const result = resolveEffectiveContextSources({
      sources: [
        { id: "fold:gone", type: "fold", custom: false, instanceEndpoint: true, availability: "missing" },
        { id: "fold:hand-added-gone", type: "fold", custom: true, availability: "missing" },
        { id: "fold:live", type: "fold", custom: false, instanceEndpoint: true, availability: "ok" },
      ],
      projectScope: scope(),
      memoryBindings: [],
      workspaceBindings: [],
      selection: { kind: "management-visible" },
    });

    expect(result.allowedSourceIds).toEqual(["fold:live"]);
    expect(result.rejected).toEqual([
      { sourceId: "fold:gone", reason: "source_unavailable", projectRelations: [] },
      { sourceId: "fold:hand-added-gone", reason: "source_unavailable", projectRelations: [] },
    ]);
    expect(sourceManageableAsProjectConnection({ id: "fold:gone", type: "fold", availability: "missing" })).toBe(false);
    // The KIND is still manageable -- which is what keeps the row in the
    // management list, visible and removable, rather than silently absent.
    expect(sourceKindManageableAsProjectConnection({ id: "fold:gone", type: "fold", availability: "missing" })).toBe(
      true,
    );
  });

  /** #700. `unreachable` is the outage state and must not behave like a
   *  deletion: refusing on it would hide half a tenant's sources for a
   *  restart, and the project is presumed to still be there. */
  it("still offers a source whose endpoint could not be reached", () => {
    const result = resolveEffectiveContextSources({
      sources: [{ id: "fold:offline", type: "fold", custom: false, instanceEndpoint: true, availability: "unreachable" }],
      projectScope: scope(),
      memoryBindings: [],
      workspaceBindings: [],
      selection: { kind: "management-visible" },
    });

    expect(result.allowedSourceIds).toEqual(["fold:offline"]);
    expect(result.rejected).toEqual([]);
  });

  /** Ownership beats membership stays ahead of all of it: a Space's index on
   *  the instance's own endpoint is still the Space's (issue #688). */
  it("keeps a resource-backed source out of management even on this instance", () => {
    const result = resolveEffectiveContextSources({
      sources: [{ id: "fold:project", type: "fold", custom: false, instanceEndpoint: true }],
      projectScope: scope(),
      memoryBindings: [memory("fold:project")],
      workspaceBindings: [],
      selection: { kind: "management-visible" },
    });

    expect(result.allowedSourceIds).toEqual([]);
    expect(result.rejected.map((entry) => entry.reason)).toEqual(["resource_source_derived"]);
  });

  it("preserves inherited provenance from the central scope resolver", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: {
        projectId: "child",
        projectSources: [{ sourceId: "fold:ordinary", relation: "inherited" }],
      },
      memoryBindings: [],
      workspaceBindings: [],
      selection: { kind: "automatic" },
    });
    expect(result.provenance["fold:ordinary"]).toEqual({
      via: "project_connection",
      projectRelation: "inherited",
    });
  });
});
