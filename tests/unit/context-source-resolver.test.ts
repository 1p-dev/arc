import { describe, expect, it } from "vitest";

import {
  resolveEffectiveContextSources,
  type ContextSourceMemoryBinding,
  type ContextSourceWorkspaceBinding,
  type EffectiveContextProjectScope,
} from "../../easyclaw/src/knowledge/context-source-resolver.js";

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
