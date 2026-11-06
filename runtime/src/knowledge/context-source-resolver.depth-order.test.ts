import { describe, expect, it } from "vitest";
import { MAX_SEARCH_SOURCES } from "../search/context-search-scope.js";
import {
  resolveEffectiveContextSources,
  type ContextSourceMemoryBinding,
  type ContextSourcePolicySource,
  type ContextSourceWorkspaceBinding,
  type ProjectContextSourceBinding,
} from "./context-source-resolver.js";

/**
 * The automatic fan-out order with project parents
 * (private-repo/1p/plans/projects/sections/07-project-parents.md, search order): the project's own and
 * Global sources in today's order, then the parent's, then the grandparent's.
 * A project with no parent must keep exactly today's order, which the first
 * case freezes.
 */

function sources(ids: readonly string[]): ContextSourcePolicySource[] {
  return ids.map((id) => ({ id, type: "fold", custom: true }));
}

function memory(
  sourceId: string,
  overrides: Partial<ContextSourceMemoryBinding> & Pick<ContextSourceMemoryBinding, "priority">,
): ContextSourceMemoryBinding {
  return {
    sourceId,
    memoryId: sourceId.replace("fold:", ""),
    projectRelation: null,
    global: false,
    readAccess: true,
    writeAccess: false,
    searchAccess: true,
    primaryOwner: false,
    legacyNamedOverlay: false,
    legacyOwnerOverlay: false,
    ownerScoped: false,
    publicAudience: false,
    ...overrides,
  };
}

function workspace(
  sourceId: string,
  overrides: Partial<ContextSourceWorkspaceBinding> & Pick<ContextSourceWorkspaceBinding, "priority">,
): ContextSourceWorkspaceBinding {
  return {
    sourceId,
    workspaceId: sourceId.replace("fold:", ""),
    projectRelation: null,
    global: false,
    readAccess: true,
    writeAccess: false,
    owner: false,
    ...overrides,
  };
}

function automatic(input: {
  memories?: ContextSourceMemoryBinding[];
  workspaces?: ContextSourceWorkspaceBinding[];
  projectSources?: ProjectContextSourceBinding[];
}): string[] {
  const ids = [
    ...(input.memories ?? []).map((binding) => binding.sourceId),
    ...(input.workspaces ?? []).map((binding) => binding.sourceId),
    ...(input.projectSources ?? []).map((binding) => binding.sourceId),
  ];
  return resolveEffectiveContextSources({
    sources: sources(ids),
    projectScope: { projectId: "project", projectSources: input.projectSources ?? [] },
    memoryBindings: input.memories ?? [],
    workspaceBindings: input.workspaces ?? [],
    selection: { kind: "automatic" },
  }).allowedSourceIds;
}

const FLAT = {
  memories: [
    memory("fold:project-memory", { priority: 2, projectRelation: "direct" }),
    memory("fold:global-memory", { priority: 1, global: true }),
    memory("fold:primary", { priority: 0, primaryOwner: true }),
  ],
  workspaces: [
    workspace("fold:project-workspace", { priority: 2, projectRelation: "direct" }),
    workspace("fold:own-workspace", { priority: 0, owner: true }),
    workspace("fold:global-workspace", { priority: 1, global: true }),
  ],
  projectSources: [
    { sourceId: "fold:connected-b", relation: "direct" as const },
    { sourceId: "fold:connected-a", relation: "direct" as const },
  ],
};

describe("automatic source order with project parents", () => {
  it("a project with no parent keeps today's order", () => {
    expect(automatic(FLAT)).toEqual([
      "fold:primary",
      "fold:global-memory",
      "fold:project-memory",
      "fold:connected-b",
      "fold:connected-a",
      "fold:own-workspace",
      "fold:global-workspace",
      "fold:project-workspace",
    ]);
  });

  it("own and Global first, then the parent's, then the grandparent's", () => {
    expect(
      automatic({
        memories: [
          ...FLAT.memories,
          memory("fold:grandparent-memory", { priority: 2, projectRelation: "inherited", inheritedDepth: 2 }),
          memory("fold:parent-memory", { priority: 2, projectRelation: "inherited", inheritedDepth: 1 }),
        ],
        workspaces: [
          ...FLAT.workspaces,
          workspace("fold:parent-workspace", { priority: 2, projectRelation: "inherited", inheritedDepth: 1 }),
        ],
        projectSources: [
          ...FLAT.projectSources,
          { sourceId: "fold:grandparent-source", relation: "inherited", depth: 2, fromProjectId: "g1" },
          { sourceId: "fold:parent-source", relation: "inherited", depth: 1, fromProjectId: "europe" },
        ],
      }),
    ).toEqual([
      "fold:primary",
      "fold:global-memory",
      "fold:project-memory",
      "fold:connected-b",
      "fold:connected-a",
      "fold:own-workspace",
      "fold:global-workspace",
      "fold:project-workspace",
      "fold:parent-memory",
      "fold:parent-source",
      "fold:parent-workspace",
      "fold:grandparent-memory",
      "fold:grandparent-source",
    ]);
  });

  it("eight parent sources cannot push out the project's own two", () => {
    const parentSources: ProjectContextSourceBinding[] = Array.from({ length: 8 }, (_, index) => ({
      sourceId: `fold:parent-${index}`,
      relation: "inherited",
      depth: 1,
      fromProjectId: "parent",
    }));
    const ordered = automatic({
      projectSources: [
        ...parentSources,
        { sourceId: "fold:own-one", relation: "direct" },
        { sourceId: "fold:own-two", relation: "direct" },
      ],
    });
    expect(ordered.slice(0, MAX_SEARCH_SOURCES)).toEqual(expect.arrayContaining(["fold:own-one", "fold:own-two"]));
    expect(ordered.slice(0, 2)).toEqual(["fold:own-one", "fold:own-two"]);
  });

  it("the primary Space stays first however many sources come from above", () => {
    const ordered = automatic({
      memories: [
        ...Array.from({ length: 10 }, (_, index) =>
          memory(`fold:inherited-${index}`, { priority: 2, projectRelation: "inherited", inheritedDepth: 1 }),
        ),
        memory("fold:primary", { priority: 0, primaryOwner: true }),
      ],
    });
    expect(ordered[0]).toBe("fold:primary");
  });

  it("an inherited source connection carries the project it comes from in its provenance", () => {
    const resolution = resolveEffectiveContextSources({
      sources: sources(["fold:parent-source", "fold:own"]),
      projectScope: {
        projectId: "child",
        projectSources: [
          { sourceId: "fold:own", relation: "direct" },
          { sourceId: "fold:parent-source", relation: "inherited", depth: 1, fromProjectId: "parent" },
        ],
      },
      memoryBindings: [],
      workspaceBindings: [],
      selection: { kind: "automatic" },
    });
    expect(resolution.provenance["fold:parent-source"]).toEqual({
      via: "project_connection",
      projectRelation: "inherited",
      fromProjectId: "parent",
    });
    expect(resolution.provenance["fold:own"]).toEqual({ via: "project_connection", projectRelation: "direct" });
  });
});
