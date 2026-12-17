/**
 * Trust boundary test for `context_search({ action: "read" })`: a sandboxed
 * (jailed) agent cannot read a local Memory Space it is not permitted to
 * search — with `source`, with a guessed source, or with no `source` via the
 * file's absolute path on disk — through the real source-policy resolver.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContextSource } from "../context-sources/service.js";
import type { MemorySpace } from "../memory-space-registry/registry.js";

const stubs = vi.hoisted(() => ({
  sources: [] as ContextSource[],
  spaces: [] as MemorySpace[],
  foldReads: [] as Array<{ project: string; path: string }>,
  jailed: new Set<string>(),
  projectLinks: {
    projectId: "proj-1",
    directFoldSourceIds: [] as string[],
    projectSourceBindings: [] as Array<{ sourceId: string; relation: "direct" }>,
    namedOnly: {
      sources: new Set<string>(),
      memories: new Set<string>(),
      workspaces: new Set<string>(),
    },
  },
}));

vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => stubs.jailed.has(String(agentId)),
}));
vi.mock("../memory-space-registry/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory-space-registry/registry.js")>()),
  listMemorySpaces: () => stubs.spaces,
}));
vi.mock("../knowledge/memory-systems.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../knowledge/memory-systems.js")>()),
  resolveMemorySystemAccess: (
    row: { slug: string; agents?: string[] },
    agentId: string,
  ): { search: boolean; read: boolean; write: boolean; owner: boolean } => {
    const allowed = Array.isArray(row.agents) && row.agents.includes(agentId);
    return { search: allowed, read: allowed, write: false, owner: false };
  },
}));
vi.mock("../context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-sources/service.js")>()),
  listSources: () => stubs.sources,
  getSource: (id: string) => stubs.sources.find((source) => source.id === id),
  getClientForSource: async () => ({
    readFile: async (project: string, filePath: string) => {
      stubs.foldReads.push({ project, path: filePath });
      return "should-not-be-read-from-fold\n";
    },
  }),
  getContextSourceResourceSnapshot: (agentId: string) => {
    const provenance = new Map<string, { slug: string; audience: "internal"; owners: string[]; indexedRoot: string }>();
    const provenanceBySourceId = new Map<
      string,
      { slug: string; audience: "internal"; owners: string[]; indexedRoot: string }
    >();
    const memories = stubs.spaces.flatMap((space) => {
      if (space.kind !== "instance") {
        return [];
      }
      const root = path.join(space.system.system_root, "memory");
      const entry = {
        slug: space.slug,
        audience: "internal" as const,
        owners: [],
        indexedRoot: root,
      };
      provenance.set(space.slug, entry);
      provenanceBySourceId.set(`fold:${space.slug}`, entry);
      const granted = space.slug === "granted-kb";
      return [
        {
          sourceId: `fold:${space.slug}`,
          memoryId: space.id,
          slug: space.slug,
          owner: false,
          global: false,
          projectRelation: "direct" as const,
          searchAccess: granted,
          readAccess: granted,
          priority: 1,
        },
      ];
    });
    return {
      memories,
      workspaces: [],
      memoryProvenanceByFoldSlug: provenance,
      memoryProvenanceBySourceId: provenanceBySourceId,
      unindexedMemories: [],
      agentId,
    };
  },
}));
vi.mock("./context-search-scope.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./context-search-scope.js")>();
  return {
    ...actual,
    buildProjectContextSearchScope: () => ({
      projectId: stubs.projectLinks.projectId,
      agents: new Set<string>(["sandbox-bot"]),
      workspaces: new Set<string>(),
      jobs: new Set<string>(),
      sessions: new Set<string>(),
      flows: new Set<string>(),
      memories: new Set<string>(["mem-denied", "mem-granted"]),
      directFoldSourceIds: stubs.projectLinks.directFoldSourceIds,
      projectSourceBindings: stubs.projectLinks.projectSourceBindings,
      memoryRelations: new Map(),
      memoryPolicies: new Map(),
      workspaceRelations: new Map(),
      workspaceConnections: new Map(),
      ownedWorkspaceIds: new Set<string>(),
      memoryInheritedDepths: new Map<string, number>(),
      workspaceInheritedDepths: new Map<string, number>(),
      namedOnly: stubs.projectLinks.namedOnly,
    }),
  };
});

import { handleFoldRead } from "./context-search-read.js";

function foldSource(slug: string): ContextSource {
  return {
    id: `fold:${slug}`,
    type: "fold",
    name: slug,
    description: null,
    config: { slug, projectId: `proj-${slug}` },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function instanceSpace(id: string, slug: string, systemRoot: string): MemorySpace {
  return {
    id,
    kind: "instance",
    slug,
    title: slug,
    provider: "fold-community",
    spaceId: id,
    indexMade: `proj-${slug}`,
    system: {
      id,
      slug,
      name: slug,
      system_root: systemRoot,
      fold_project_slug: slug,
      fold_project_id: `proj-${slug}`,
      audience: "internal",
      owner_agent_id: null,
    } as unknown as Extract<MemorySpace, { kind: "instance" }>["system"],
  };
}

describe("sandboxed agent cannot read an unsearchable local Memory Space (T-1202)", () => {
  let tmpDir: string;
  let deniedRoot: string;
  let grantedRoot: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "read-sandbox-t1202-"));
    const deniedSpace = path.join(tmpDir, "div-example-runtime");
    const grantedSpace = path.join(tmpDir, "granted-kb");
    deniedRoot = path.join(deniedSpace, "memory");
    grantedRoot = path.join(grantedSpace, "memory");
    fs.mkdirSync(path.join(deniedRoot, "gateway"), { recursive: true });
    fs.mkdirSync(path.join(grantedRoot, "faq"), { recursive: true });
    fs.writeFileSync(path.join(deniedRoot, "gateway", "private.md"), "sandbox-must-not-see-this\n");
    fs.writeFileSync(path.join(grantedRoot, "faq", "hours.md"), "Open 9 to 5.\n");

    stubs.jailed = new Set(["sandbox-bot"]);
    stubs.sources = [foldSource("div-example-runtime"), foldSource("granted-kb")];
    stubs.spaces = [
      instanceSpace("mem-denied", "div-example-runtime", deniedSpace),
      instanceSpace("mem-granted", "granted-kb", grantedSpace),
    ];
    stubs.projectLinks = {
      projectId: "proj-1",
      directFoldSourceIds: ["fold:div-example-runtime", "fold:granted-kb"],
      projectSourceBindings: [
        { sourceId: "fold:div-example-runtime", relation: "direct" },
        { sourceId: "fold:granted-kb", relation: "direct" },
      ],
      namedOnly: {
        sources: new Set(["fold:div-example-runtime"]),
        memories: new Set(["mem-denied"]),
        workspaces: new Set(),
      },
    };
    stubs.foldReads = [];
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refuses direct, guessed-source, and no-source reads of a space the sandboxed agent cannot search", async () => {
    const direct = await handleFoldRead("sandbox-bot", "proj-1", {
      source: "fold:div-example-runtime",
      path: "gateway/private.md",
    });
    expect(direct).toMatch(/^context_search: error \| fold:div-example-runtime isn't searchable from this chat/);
    expect(direct).not.toContain("sandbox-must-not-see-this");

    const guessed = await handleFoldRead("sandbox-bot", "proj-1", {
      source: "fold:other",
      path: "gateway/private.md",
    });
    expect(guessed).toMatch(/^context_search: error \| fold:other isn't searchable from this chat/);
    expect(guessed).not.toContain("sandbox-must-not-see-this");

    const byAbsolute = await handleFoldRead("sandbox-bot", "proj-1", {
      path: path.join(deniedRoot, "gateway", "private.md"),
    });
    expect(byAbsolute).toMatch(/^context_search: error \| read needs `source`/);
    expect(byAbsolute).not.toContain("sandbox-must-not-see-this");

    // Even when a granted space works on disk, the denied space stays closed.
    const granted = await handleFoldRead("sandbox-bot", "proj-1", {
      source: "fold:granted-kb",
      path: "faq/hours.md",
    });
    expect(granted).toContain("Open 9 to 5.");
    expect(stubs.foldReads).toEqual([]);
  });
});
