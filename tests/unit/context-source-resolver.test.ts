import { describe, expect, it } from "vitest";

import {
  resolveEffectiveContextSources,
  type ContextSourceMemoryBinding,
  type ContextSourceWorkspaceBinding,
  type EffectiveContextProjectScope,
} from "../../plugin/src/tools/context-source-resolver.js";

const sources = [
  { id: "fold:memory-a", type: "fold" },
  { id: "fold:memory-b", type: "fold" },
  { id: "fold:workspace-a", type: "fold" },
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
    isOwner: false,
    hasNamedAccess: false,
    namedRead: false,
    namedSearch: false,
    wildcardRead: false,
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
    ...overrides,
  };
}

describe("effective context source resolver", () => {
  it("automatically combines project connections, accessible memories, and project workspaces", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope("fold:ordinary"),
      memoryBindings: [memory("fold:memory-a", { namedSearch: true })],
      workspaceBindings: [workspace("fold:workspace-a")],
      selection: { kind: "automatic" },
    });

    expect(result.allowedSourceIds).toEqual([
      "fold:ordinary",
      "fold:memory-a",
      "fold:workspace-a",
    ]);
    expect(result.provenance).toEqual({
      "fold:ordinary": { via: "project_connection", projectRelation: "direct" },
      "fold:memory-a": { via: "memory", projectRelation: "direct" },
      "fold:workspace-a": { via: "workspace", projectRelation: "direct" },
    });
  });

  it("does not make an ordinary source global merely because it is registered", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope(),
      memoryBindings: [],
      workspaceBindings: [],
      selection: { kind: "explicit", sourceIds: ["fold:ordinary"] },
    });
    expect(result.rejected).toEqual([
      {
        sourceId: "fold:ordinary",
        reason: "source_not_connected_to_project",
        projectRelations: [],
      },
    ]);
  });

  it("rejects a selected source when its backing Memory Space belongs only to another project", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope("fold:memory-a"),
      memoryBindings: [
        memory("fold:memory-a", { projectRelation: null, isOwner: true }),
      ],
      workspaceBindings: [],
      selection: { kind: "automatic" },
    });
    expect(result.rejected).toEqual([
      {
        sourceId: "fold:memory-a",
        reason: "memory_not_in_project",
        projectRelations: [],
      },
    ]);
  });

  it("requires project membership and automatic ACL on the same Memory Space binding", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope("fold:memory-a"),
      memoryBindings: [
        memory("fold:memory-a", { projectRelation: "direct" }),
        memory("fold:memory-a", { projectRelation: null, namedSearch: true }),
      ],
      workspaceBindings: [],
      selection: { kind: "automatic" },
    });
    expect(result.rejected).toEqual([
      {
        sourceId: "fold:memory-a",
        reason: "memory_auto_access_denied",
        projectRelations: ["direct"],
      },
    ]);
  });

  it("allows explicit memory selection through owner, named r:true, or wildcard r:true", () => {
    for (const grant of [
      { isOwner: true },
      { hasNamedAccess: true, namedRead: true },
      { wildcardRead: true },
    ]) {
      const result = resolveEffectiveContextSources({
        sources,
        projectScope: scope(),
        memoryBindings: [memory("fold:memory-a", grant)],
        workspaceBindings: [],
        selection: { kind: "explicit", sourceIds: ["fold:memory-a"] },
      });
      expect(result.allowedSourceIds).toEqual(["fold:memory-a"]);
    }
  });

  it("lets a named ACL row override wildcard read access", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope(),
      memoryBindings: [
        memory("fold:memory-a", {
          hasNamedAccess: true,
          namedRead: false,
          wildcardRead: true,
        }),
      ],
      workspaceBindings: [],
      selection: { kind: "explicit", sourceIds: ["fold:memory-a"] },
    });
    expect(result.rejected[0]?.reason).toBe("memory_read_access_denied");
  });

  it("fails a mixed explicit selection with stable reasons", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope("fold:ordinary"),
      memoryBindings: [
        memory("fold:memory-a", { hasNamedAccess: true, namedRead: true }),
        memory("fold:memory-b", {
          projectRelation: null,
          hasNamedAccess: true,
          namedRead: true,
        }),
      ],
      workspaceBindings: [],
      selection: {
        kind: "explicit",
        sourceIds: ["fold:ordinary", "fold:memory-a", "fold:memory-b", "fold:missing"],
      },
    });

    expect(result.allowedSourceIds).toEqual(["fold:ordinary", "fold:memory-a"]);
    expect(result.rejected).toEqual([
      {
        sourceId: "fold:memory-b",
        reason: "memory_not_in_project",
        projectRelations: [],
      },
      { sourceId: "fold:missing", reason: "unknown_source", projectRelations: [] },
    ]);
  });

  it("requires a Workspace binding in the effective project scope", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope("fold:workspace-a"),
      memoryBindings: [],
      workspaceBindings: [workspace("fold:workspace-a", { projectRelation: null })],
      selection: { kind: "explicit", sourceIds: ["fold:workspace-a"] },
    });
    expect(result.rejected[0]?.reason).toBe("workspace_not_in_project");
  });

  it("allows management to discover ordinary catalogue sources but hides unavailable resources", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope(),
      memoryBindings: [
        memory("fold:memory-a", { hasNamedAccess: true, namedRead: true }),
        memory("fold:memory-b", {
          projectRelation: null,
          hasNamedAccess: true,
          namedRead: true,
        }),
      ],
      workspaceBindings: [workspace("fold:workspace-a", { projectRelation: null })],
      selection: { kind: "management-visible" },
    });

    expect(result.allowedSourceIds).toEqual(["fold:ordinary", "fold:unconnected"]);
    expect(result.rejected.map((entry) => entry.reason)).toEqual([
      "resource_source_derived",
      "resource_source_derived",
      "resource_source_derived",
    ]);
  });

  it("rejects resource-derived sources from direct project Fold management", () => {
    const result = resolveEffectiveContextSources({
      sources,
      projectScope: scope(),
      memoryBindings: [
        memory("fold:memory-a", { hasNamedAccess: true, namedRead: true }),
      ],
      workspaceBindings: [workspace("fold:workspace-a")],
      selection: {
        kind: "management-selection",
        sourceIds: ["fold:memory-a", "fold:workspace-a"],
      },
    });
    expect(result.rejected.map((entry) => entry.reason)).toEqual([
      "resource_source_derived",
      "resource_source_derived",
    ]);
  });

  it("returns no dynamic source without an effective project scope", () => {
    const result = resolveEffectiveContextSources({
      sources,
      memoryBindings: [
        memory("fold:memory-a", {
          projectRelation: null,
          hasNamedAccess: true,
          namedRead: true,
        }),
      ],
      workspaceBindings: [],
      selection: {
        kind: "explicit",
        sourceIds: ["fold:memory-a", "fold:ordinary"],
      },
    });
    expect(result.allowedSourceIds).toEqual([]);
    expect(result.rejected.map((entry) => entry.reason)).toEqual([
      "memory_not_in_project",
      "source_not_connected_to_project",
    ]);
  });

  it("preserves inherited provenance supplied by a future central scope resolver", () => {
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
