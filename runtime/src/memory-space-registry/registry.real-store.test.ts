/**
 * The one registry of memory spaces over the real stores (section 10): every
 * kind listed by one id, the instance's own spaces brought level from
 * orchestration.db with their links rewritten to that id, the one attach path
 * with its cap, a search setting on a space used in every project, the names a
 * caller may use and those that name nothing, and the index the instance made.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveEffectiveContextSources } from "../knowledge/context-source-resolver.js";
import { deleteMemorySystem } from "../knowledge/memory-systems.js";
import { keptInOrderHere } from "../memory-providers/sleep.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { readNamedOnlyItemIds } from "../projects/knowledge-inheritance.js";
import { createProject, listProjectsForEntity, setProjectLink, setSystemAgentIds } from "../projects/store.js";
import {
  getGlobalMemoryAccess,
  setGlobalMemoryAccess,
  setMemorySpaceSearchMode,
  setProjectMemoryAccess,
} from "./attach.js";
import { memorySpaceIndexMadeHere, recordMemorySpaceIndexMade } from "./index-made.js";
import { bringInstanceMemorySpacesLevel } from "./level.js";
import { slugNamesAnotherSpace } from "./linkable.js";
import { listMemorySpaces, resolveMemorySpace } from "./registry.js";
import { readStoredMemorySpace, saveConnectedMemorySpace } from "./store.js";

let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-space-registry-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

const SHARED = JSON.stringify({ audience: "internal", owners: [], agents: {} });

/** One of the instance's own spaces, written straight into its Memory Space registry. */
function instanceSpace(
  slug: string,
  options: { owner?: string; foldProject?: string; foldProjectId?: string } = {},
): string {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (slug, workspace_path, system_root, access_json, fold_project, fold_project_id,
         created_at, updated_at, space_kind, owner_agent_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      slug,
      path.join(scratch, slug),
      path.join(scratch, slug, "memory"),
      SHARED,
      options.foldProject ?? null,
      options.foldProjectId ?? null,
      now,
      now,
      options.owner ? "agent" : "shared",
      options.owner ?? null,
    );
  return (
    getOrchestrationDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = ?").get(slug) as {
      memory_id: string;
    }
  ).memory_id;
}

function connectedSpace(spaceId: string, held?: { level: "read" | "contribute" }): string {
  return saveConnectedMemorySpace({
    provider: "fold-cloud",
    spaceId,
    title: `Space ${spaceId}`,
    account: "fold-cloud:1",
    ...(held ? { held } : {}),
    indexSource: `manual-fold:${spaceId}`,
  });
}

function memoryLinks() {
  return getPlayerOneDb()
    .prepare("SELECT project_id, entity_id, access FROM project_links WHERE entity_type = 'memory' ORDER BY project_id")
    .all();
}

function systemsForLevel() {
  return getOrchestrationDb()
    .prepare("SELECT slug, memory_id, fold_project, fold_project_id FROM memory_systems")
    .all() as Array<{ slug: string; memory_id: string; fold_project: string | null; fold_project_id: string | null }>;
}

describe("the list", () => {
  it("holds every kind by its registry id: the instance's own by its memory_id, recorded as it is first read", () => {
    const own = instanceSpace("team-notes");
    const connected = connectedSpace("docs-1");
    expect(listMemorySpaces().map((space) => [space.kind, space.id])).toEqual([
      ["instance", own],
      ["connected", connected],
    ]);
    expect(readStoredMemorySpace(own)).toMatchObject({ kind: "instance", spaceId: own });
  });

  it("gives Engram the instance's own spaces, each with the provider that keeps it in order here", () => {
    instanceSpace("team-notes");
    connectedSpace("docs-1");
    const instance = listMemorySpaces().filter((space) => space.kind === "instance");
    expect(instance).toHaveLength(1);
    expect(instance.every((space) => keptInOrderHere(space))).toBe(true);
  });
});

describe("the level with the instance's own spaces", () => {
  it("rewrites every link, every-project link and search setting that names a space by its slug, and a second run changes nothing", () => {
    const project = createProject({ name: "Launches" });
    // Rows an older build wrote, before the space was ever read through the registry.
    setProjectLink({ projectId: project.id, entityType: "memory", entityId: "team-notes", access: "manage" });
    getPlayerOneDb()
      .prepare(
        "INSERT INTO global_links (entity_type, entity_id, access, created_at, updated_at) VALUES ('memory', 'team-notes', 'use', 'x', 'x')",
      )
      .run();
    getPlayerOneDb()
      .prepare(
        "INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, updated_at, search_mode) VALUES (?, 'memory', 'team-notes', 1, 'x', 'named')",
      )
      .run(project.id);
    const id = instanceSpace("team-notes");

    expect(bringInstanceMemorySpacesLevel(systemsForLevel())).toBe(1);
    expect(memoryLinks()).toEqual([{ project_id: project.id, entity_id: id, access: "manage" }]);
    expect(getPlayerOneDb().prepare("SELECT entity_id FROM global_links WHERE entity_type = 'memory'").all()).toEqual([
      { entity_id: id },
    ]);
    expect([...readNamedOnlyItemIds(project.id, "memory")]).toEqual([id]);

    expect(bringInstanceMemorySpacesLevel(systemsForLevel())).toBe(0);
    expect(memoryLinks()).toEqual([{ project_id: project.id, entity_id: id, access: "manage" }]);
  });

  it("leaves a link alone whose slug is another space's registry id", () => {
    const project = createProject({ name: "Launches" });
    const connected = connectedSpace("docs-1");
    // A crafted slug equal to the connected space's registry id.
    instanceSpace(connected);
    setProjectLink({ projectId: project.id, entityType: "memory", entityId: connected, access: "use" });
    bringInstanceMemorySpacesLevel(systemsForLevel());
    expect(memoryLinks()).toEqual([{ project_id: project.id, entity_id: connected, access: "use" }]);
  });
});

describe("a slug that is another space's registry id", () => {
  it("is said to name that space, and deleting the space it slugs never drops the other's links", () => {
    const project = createProject({ name: "Launches" });
    const connected = connectedSpace("docs-1");
    setProjectMemoryAccess({ projectId: project.id, memoryId: connected, linkPolicy: "use" });
    // The slug grammar admits a lowercase uuid: a row written with the connected space's id as its slug.
    instanceSpace(connected);
    expect(slugNamesAnotherSpace(connected)).toBe(true);
    expect(slugNamesAnotherSpace("team-notes")).toBe(false);

    expect(deleteMemorySystem(connected)).toBe(true);
    expect(memoryLinks()).toEqual([{ project_id: project.id, entity_id: connected, access: "use" }]);
  });
});

describe("the one attach path", () => {
  it("takes a slug, writes the registry id, and refuses an agent's primary space", () => {
    const project = createProject({ name: "Launches" });
    const id = instanceSpace("team-notes");
    instanceSpace("agent-own", { owner: "scout" });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "team-notes", linkPolicy: "use" });
    expect(listProjectsForEntity("memory", id).map((linked) => linked.id)).toEqual([project.id]);
    expect(() => setProjectMemoryAccess({ projectId: project.id, memoryId: "agent-own", linkPolicy: "use" })).toThrow(
      /agent primary Memory Space cannot be scoped separately/,
    );
  });

  it("names nothing by an id or a slug that differs only by case, or by none at all", () => {
    const id = instanceSpace("team-notes");
    const connected = connectedSpace("docs-1");
    expect(resolveMemorySpace(id.toUpperCase())).toBeNull();
    expect(resolveMemorySpace("Team-Notes")).toBeNull();
    expect(resolveMemorySpace("manual-fold:DOCS-1")).toBeNull();
    expect(resolveMemorySpace("")).toBeNull();
    expect(resolveMemorySpace(undefined)).toBeNull();
    // Older forms name the space exactly: a slug, a connected space's source id.
    expect(resolveMemorySpace(" team-notes ")?.id).toBe(id);
    expect(resolveMemorySpace("manual-fold:docs-1")?.id).toBe(connected);
  });

  it("caps a connected space at use where the account holds Viewer, naming the level", () => {
    const project = createProject({ name: "Launches" });
    const viewer = connectedSpace("docs-1", { level: "read" });
    expect(() => setProjectMemoryAccess({ projectId: project.id, memoryId: viewer, linkPolicy: "manage" })).toThrow(
      /holds Viewer/,
    );
    expect(memoryLinks()).toEqual([]);
    setProjectMemoryAccess({ projectId: project.id, memoryId: viewer, linkPolicy: "use" });
    expect(memoryLinks()).toEqual([{ project_id: project.id, entity_id: viewer, access: "use" }]);
  });

  it("needs the caller's yes for manage in every project, whatever the space's kind", () => {
    const connected = connectedSpace("docs-1", { level: "contribute" });
    expect(() => setGlobalMemoryAccess({ memoryId: connected, enabled: true, linkPolicy: "manage" })).toThrow(
      /requires explicit confirmation/,
    );
    setGlobalMemoryAccess({ memoryId: connected, enabled: true, linkPolicy: "manage", confirmGlobalWrite: true });
    expect(getGlobalMemoryAccess(connected)).toEqual({ enabled: true, linkPolicy: "manage" });
  });
});

describe("a space used in every project", () => {
  it("takes a search setting, and search then reaches it only when a call names it", () => {
    const project = createProject({ name: "Launches" });
    const connected = connectedSpace("docs-1");
    setGlobalMemoryAccess({ memoryId: connected, enabled: true, linkPolicy: "use" });

    expect(setMemorySpaceSearchMode({ memoryId: connected, projectId: project.id, searchMode: "named" })).toMatchObject(
      {
        searchMode: "named",
      },
    );
    const named = readNamedOnlyItemIds(project.id, "memory");
    expect([...named]).toEqual([connected]);

    const binding = {
      sourceId: "manual-fold:docs-1",
      memoryId: connected,
      projectRelation: null,
      global: true,
      readAccess: true,
      writeAccess: false,
      searchAccess: true,
      primaryOwner: false,
      legacyNamedOverlay: false,
      legacyOwnerOverlay: false,
      ownerScoped: false,
      publicAudience: false,
      priority: 1,
    };
    const resolve = (kind: "automatic" | "explicit") =>
      resolveEffectiveContextSources({
        sources: [{ id: "manual-fold:docs-1", type: "fold" }],
        projectScope: {
          projectId: project.id,
          projectSources: [],
          namedOnly: { memories: named, workspaces: new Set(), sources: new Set() },
        },
        memoryBindings: [binding],
        workspaceBindings: [],
        selection: kind === "automatic" ? { kind } : { kind, sourceIds: ["manual-fold:docs-1"] },
      });
    expect(resolve("automatic")).toMatchObject({ allowedSourceIds: [], namedOnlySourceIds: ["manual-fold:docs-1"] });
    expect(resolve("explicit").allowedSourceIds).toEqual(["manual-fold:docs-1"]);
  });
});

describe("the index the instance made", () => {
  it("is the one recorded when the instance made it, and no other binding", () => {
    const id = instanceSpace("team-notes", { foldProject: "team-notes", foldProjectId: "project-made" });
    listMemorySpaces();
    const binding = { slug: "team-notes", fold_project: "team-notes", fold_project_id: "project-made" };
    // Recorded on first read as predating the registry, by the slug the instance gives an index it makes.
    expect(memorySpaceIndexMadeHere(binding)).toBe(true);
    // Rebound to an index someone else made: adopted, never the instance's.
    expect(
      memorySpaceIndexMadeHere({ ...binding, fold_project: "shared-corpus", fold_project_id: "project-theirs" }),
    ).toBe(false);
    recordMemorySpaceIndexMade(id, "project-new");
    expect(memorySpaceIndexMadeHere({ ...binding, fold_project_id: "project-new" })).toBe(true);
    expect(memorySpaceIndexMadeHere({ ...binding, fold_project_id: "project-made" })).toBe(false);
  });

  it("is never assumed for a space bound to an index under a name the instance does not give one", () => {
    instanceSpace("team-notes", { foldProject: "agent-corpus", foldProjectId: "project-adopted" });
    listMemorySpaces();
    expect(
      memorySpaceIndexMadeHere({
        slug: "team-notes",
        fold_project: "agent-corpus",
        fold_project_id: "project-adopted",
      }),
    ).toBe(false);
    // And a space the registry does not hold at all fails closed.
    expect(memorySpaceIndexMadeHere({ slug: "nobody", fold_project: "nobody", fold_project_id: "x" })).toBe(false);
  });
});
