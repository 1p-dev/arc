import { describe, expect, it } from "vitest";
import {
  resolveEffectiveContextSources,
  type ContextSourceMemoryBinding,
  type ContextSourceWorkspaceBinding,
  type EffectiveContextProjectScope,
  type ProjectContextSourceBinding,
} from "./context-source-resolver.js";

/**
 * A connection set to be searched only when named stays connected and
 * reachable, but the automatic fan-out leaves it out and reports it, so an
 * agent can name it in `sources` when it needs it (Frank, 2026-11-18).
 */

function memory(slug: string, overrides: Partial<ContextSourceMemoryBinding> = {}): ContextSourceMemoryBinding {
  return {
    sourceId: `fold:${slug}`,
    memoryId: slug,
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

function workspace(id: string, overrides: Partial<ContextSourceWorkspaceBinding> = {}): ContextSourceWorkspaceBinding {
  return {
    sourceId: `fold:${id}`,
    workspaceId: id,
    projectRelation: "direct",
    global: false,
    readAccess: true,
    writeAccess: false,
    owner: false,
    priority: 2,
    ...overrides,
  };
}

type Named = NonNullable<EffectiveContextProjectScope["namedOnly"]>;

function resolve(input: {
  memories?: ContextSourceMemoryBinding[];
  workspaces?: ContextSourceWorkspaceBinding[];
  projectSources?: ProjectContextSourceBinding[];
  namedOnly?: Partial<Named>;
  explicit?: string[];
}) {
  const memories = input.memories ?? [];
  const workspaces = input.workspaces ?? [];
  const projectSources = input.projectSources ?? [];
  const ids = [
    ...memories.map((binding) => binding.sourceId),
    ...workspaces.map((binding) => binding.sourceId),
    ...projectSources.map((binding) => binding.sourceId),
  ];
  return resolveEffectiveContextSources({
    sources: ids.map((id) => ({ id, type: "fold", custom: true })),
    projectScope: {
      projectId: "project",
      projectSources,
      ...(input.namedOnly
        ? {
            namedOnly: {
              memories: input.namedOnly.memories ?? new Set(),
              workspaces: input.namedOnly.workspaces ?? new Set(),
              sources: input.namedOnly.sources ?? new Set(),
            },
          }
        : {}),
    },
    memoryBindings: memories,
    workspaceBindings: workspaces,
    selection: input.explicit ? { kind: "explicit", sourceIds: input.explicit } : { kind: "automatic" },
  });
}

const CODE: ProjectContextSourceBinding = { sourceId: "fold:code", relation: "direct" };

describe("connections searched only when named", () => {
  it("leaves nothing out when no connection is set (every existing project)", () => {
    const result = resolve({ memories: [memory("arc")], workspaces: [workspace("files")], projectSources: [CODE] });
    expect(result.allowedSourceIds).toEqual(["fold:arc", "fold:code", "fold:files"]);
    expect(result.namedOnlySourceIds).toEqual([]);
  });

  it("leaves a named-only Memory Space, Workspace and Fold source out of automatic search and lists them", () => {
    const result = resolve({
      memories: [memory("arc"), memory("division")],
      workspaces: [workspace("files")],
      projectSources: [CODE, { sourceId: "fold:archive", relation: "direct" }],
      namedOnly: {
        memories: new Set(["division"]),
        workspaces: new Set(["files"]),
        sources: new Set(["fold:archive"]),
      },
    });
    expect(result.allowedSourceIds).toEqual(["fold:arc", "fold:code"]);
    expect(result.namedOnlySourceIds).toEqual(["fold:archive", "fold:division", "fold:files"]);
  });

  it("still searches each of them when a call names it", () => {
    const result = resolve({
      memories: [memory("division")],
      workspaces: [workspace("files")],
      projectSources: [{ sourceId: "fold:archive", relation: "direct" }],
      namedOnly: {
        memories: new Set(["division"]),
        workspaces: new Set(["files"]),
        sources: new Set(["fold:archive"]),
      },
      explicit: ["fold:division", "fold:files", "fold:archive"],
    });
    expect(result.allowedSourceIds).toEqual(["fold:division", "fold:files", "fold:archive"]);
    expect(result.rejected).toEqual([]);
    expect(result.namedOnlySourceIds).toBeUndefined();
  });

  it("never sets aside the caller's own Space or its own Workspace", () => {
    const result = resolve({
      memories: [memory("mine", { primaryOwner: true, priority: 0, projectRelation: null })],
      workspaces: [workspace("own-files", { owner: true, priority: 0, projectRelation: null })],
      namedOnly: { memories: new Set(["mine"]), workspaces: new Set(["own-files"]) },
    });
    expect(result.allowedSourceIds).toEqual(["fold:mine", "fold:own-files"]);
    expect(result.namedOnlySourceIds).toEqual([]);
  });

  it("keeps an inherited source named-only, and lists it", () => {
    const result = resolve({
      projectSources: [CODE, { sourceId: "fold:parent-code", relation: "inherited", depth: 1 }],
      namedOnly: { sources: new Set(["fold:parent-code"]) },
    });
    expect(result.allowedSourceIds).toEqual(["fold:code"]);
    expect(result.namedOnlySourceIds).toEqual(["fold:parent-code"]);
  });

  it("frees the slots it held, so code past the old limit is searched", () => {
    const spaces = Array.from({ length: 8 }, (_, index) => memory(`div-${index}`));
    const result = resolve({
      memories: spaces,
      projectSources: [CODE],
      namedOnly: { memories: new Set(spaces.map((binding) => binding.memoryId)) },
    });
    expect(result.allowedSourceIds).toEqual(["fold:code"]);
    expect(result.namedOnlySourceIds).toHaveLength(8);
  });

  it("does not list a named-only Space the caller cannot read", () => {
    const result = resolve({
      memories: [memory("private", { readAccess: false, searchAccess: false })],
      namedOnly: { memories: new Set(["private"]) },
    });
    expect(result.allowedSourceIds).toEqual([]);
    expect(result.namedOnlySourceIds).toEqual([]);
  });

  it("omits stale, non-fold or resource-shadowed named-only sources that explicit selection refuses", () => {
    const input = {
      sources: [
        { id: "fold:valid", type: "fold", custom: true },
        { id: "fold:not-fold", type: "other", custom: true },
        { id: "fold:shadowed", type: "fold", custom: true },
      ],
      projectScope: {
        projectId: "project",
        projectSources: [
          { sourceId: "fold:valid", relation: "direct" as const },
          { sourceId: "fold:deleted", relation: "direct" as const },
          { sourceId: "fold:not-fold", relation: "direct" as const },
          { sourceId: "fold:shadowed", relation: "direct" as const },
        ],
        namedOnly: {
          memories: new Set(["missing-mem", "nonfold-mem"]),
          workspaces: new Set(["missing-ws"]),
          sources: new Set(["fold:valid", "fold:deleted", "fold:not-fold", "fold:shadowed"]),
        },
      },
      memoryBindings: [
        // Shadowing an out-of-project Memory Space even though projectSources still names it.
        memory("other-project", { sourceId: "fold:shadowed", projectRelation: null }),
        // Backing source row disappeared or is no longer a Fold source.
        memory("missing-mem", { sourceId: "fold:deleted-mem" }),
        memory("nonfold-mem", { sourceId: "fold:not-fold" }),
      ],
      workspaceBindings: [workspace("missing-ws", { sourceId: "fold:deleted-ws" })],
    };

    const automatic = resolveEffectiveContextSources({ ...input, selection: { kind: "automatic" } });
    expect(automatic.namedOnlySourceIds).toEqual(["fold:valid"]);

    // Invariant: every listed named-only source succeeds when passed back explicitly.
    const explicit = resolveEffectiveContextSources({
      ...input,
      selection: { kind: "explicit", sourceIds: automatic.namedOnlySourceIds ?? [] },
    });
    expect(explicit.allowedSourceIds).toEqual(["fold:valid"]);
    expect(explicit.rejected).toEqual([]);
  });
});
