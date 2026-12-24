/**
 * The one registry of memory spaces over the real stores (section 10): every
 * kind listed by one id, the instance's own spaces brought level from
 * orchestration.db with their links rewritten to that id, the one attach path
 * with its cap and its refusals, a search setting on a space used in every
 * project, the names a caller may use and those that name nothing, a connected
 * memory kept to be connected again, and the index the instance made.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveEffectiveContextSources } from "../knowledge/context-source-resolver.js";
import { deleteMemorySystem, registerMemorySystem } from "../knowledge/memory-systems.js";
import { keptInOrderHere } from "../memory-providers/sleep.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { updateKnowledgeInheritance } from "../projects/knowledge-inheritance-update.js";
import { readNamedOnlyItemIds } from "../projects/knowledge-inheritance.js";
import { createProject, listProjectsForEntity, setProjectLink, setSystemAgentIds } from "../projects/store.js";
import {
  getGlobalMemoryAccess,
  requireAttachableMemorySpace,
  setGlobalMemoryAccess,
  setProjectMemoryAccess,
} from "./attach.js";
import { memorySpaceIndexMadeHere, recordMemorySpaceIndexMade } from "./index-made.js";
import { bringInstanceMemorySpacesLevel } from "./level.js";
import { slugNamesAnotherSpace } from "./linkable.js";
import { listConnectAgainMemorySpaces, listMemorySpaces, resolveMemorySpace } from "./registry.js";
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

/** A memory account here, written as its store writes one. */
function accountHere(id = "fold-cloud:1"): void {
  getPlayerOneDb()
    .prepare(
      `INSERT OR IGNORE INTO memory_accounts (id, provider, name, url, place, confirmed_at, created_at, updated_at)
       VALUES (?, 'fold-cloud', 'Fold', 'https://query.fold.example', 'automatic', 1, 1, 1)`,
    )
    .run(id);
}

/** A connected memory, from an account that is here, with the level the account holds where one is given. */
function connectedSpace(spaceId: string, held?: { level?: "read" | "contribute" }, account = "fold-cloud:1"): string {
  if (account === "fold-cloud:1") {
    accountHere(account);
  }
  return saveConnectedMemorySpace({
    provider: "fold-cloud",
    spaceId,
    title: `Space ${spaceId}`,
    account,
    held: held ?? { level: "contribute" },
    indexSource: `manual-fold:${spaceId}`,
  }).id;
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

  it.each([
    [
      "a project's link",
      "INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access) VALUES (?, 'memory', 'team-notes', 'x', 'use')",
      "SELECT entity_id AS id FROM project_links WHERE entity_type = 'memory'",
    ],
    [
      "an every-project link",
      "INSERT INTO global_links (entity_type, entity_id, access, created_at, updated_at) SELECT 'memory', 'team-notes', 'use', 'x', 'x' FROM projects WHERE id = ?",
      "SELECT entity_id AS id FROM global_links WHERE entity_type = 'memory'",
    ],
    [
      "a search setting",
      "INSERT INTO project_knowledge_settings (project_id, item_type, item_id, pass_on, updated_at, search_mode) VALUES (?, 'memory', 'team-notes', 1, 'x', 'named')",
      "SELECT item_id AS id FROM project_knowledge_settings WHERE item_type = 'memory'",
    ],
  ])("finds the slug where only %s names it", (_what, insert, read) => {
    const project = createProject({ name: "Launches" });
    getPlayerOneDb().prepare(insert).run(project.id);
    const id = instanceSpace("team-notes");

    expect(bringInstanceMemorySpacesLevel(systemsForLevel())).toBe(1);
    expect(getPlayerOneDb().prepare(read).all()).toEqual([{ id }]);
  });

  it("is reached by registering a space: the space is recorded, and registering it again is fine", () => {
    const root = path.join(scratch, "workspace", "memories", "team-notes");
    fs.mkdirSync(path.join(root, "system"), { recursive: true });
    for (const file of ["README.md", "READ.md", "WRITE.md"]) {
      fs.writeFileSync(path.join(root, file), "# Team notes\n");
    }
    fs.writeFileSync(
      path.join(root, "system", "access.json"),
      JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: true, w: false, s: false } } }),
    );
    const input = { slug: "team-notes", workspace_path: path.join(scratch, "workspace"), system_root: root };

    const registered = registerMemorySystem(input);
    expect(readStoredMemorySpace(registered.memory_id)).toMatchObject({ kind: "instance" });
    expect(registerMemorySystem(input).memory_id).toBe(registered.memory_id);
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
      expect.objectContaining({
        code: "memory_space_follows_agent",
        message: expect.stringContaining('context_connections kind=agents agentIds=["scout"]'),
      }),
    );
  });

  it("refuses with a code, what it tried and the next step, quoting what the caller named", () => {
    const project = createProject({ name: "Launches" });
    const id = instanceSpace("team-notes");
    expect(() => requireAttachableMemorySpace("no such space")).toThrow(
      expect.objectContaining({
        code: "memory_space_not_found",
        message: expect.stringMatching(
          /^No memory space is named "no such space": .* context_connections action=inspect/,
        ),
      }),
    );
    expect(() => setProjectMemoryAccess({ projectId: "nope", memoryId: id, linkPolicy: "use" })).toThrow(
      expect.objectContaining({ code: "project_not_found", message: expect.stringContaining('"nope"') }),
    );
    expect(() =>
      setProjectMemoryAccess({ projectId: project.id, memoryId: id, linkPolicy: "write" as unknown as "use" }),
    ).toThrow(expect.objectContaining({ code: "memory_access_invalid", message: expect.stringContaining('"write"') }));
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

  it("caps a connected space at use where its provider says levels and none is known, saying why", () => {
    const project = createProject({ name: "Launches" });
    const unknown = connectedSpace("docs-1", {});
    expect(() => setProjectMemoryAccess({ projectId: project.id, memoryId: unknown, linkPolicy: "manage" })).toThrow(
      expect.objectContaining({
        code: "memory_level_unknown",
        message: expect.stringContaining('Connect it as "use"'),
      }),
    );
    expect(memoryLinks()).toEqual([]);
  });

  it("needs the caller's yes for manage in every project, whatever the space's kind, and names the flag that gives it", () => {
    const connected = connectedSpace("docs-1", { level: "contribute" });
    expect(() => setGlobalMemoryAccess({ memoryId: connected, enabled: true, linkPolicy: "manage" })).toThrow(
      expect.objectContaining({
        code: "global_write_confirmation_required",
        message: expect.stringContaining("confirmGlobalWrite: true"),
      }),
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

    expect(
      updateKnowledgeInheritance({ projectId: project.id, itemType: "memory", itemId: connected, searchMode: "named" }),
    ).toMatchObject({ searchMode: "named" });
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

describe("a connected memory kept to be connected again", () => {
  it("is listed apart, names no space, and refuses a change of places with the step that makes it live", () => {
    const project = createProject({ name: "Launches" });
    // As a full restore leaves it: no index record here.
    accountHere();
    const restored = saveConnectedMemorySpace({
      provider: "fold-cloud",
      spaceId: "docs-1",
      title: "Docs",
      account: "fold-cloud:1",
      indexSource: "manual-fold:docs-1",
    }).id;
    getPlayerOneDb().prepare("UPDATE memory_spaces SET index_source = NULL WHERE id = ?").run(restored);
    // Its account is gone: kept, never lost.
    const orphaned = connectedSpace("docs-2", { level: "contribute" }, "fold-cloud:gone");

    expect(listMemorySpaces()).toEqual([]);
    expect(resolveMemorySpace(restored)).toBeNull();
    // Both rows are written in the same millisecond, and the registry orders ties by their random ids.
    const byId = (left: unknown[], right: unknown[]) => String(left[0]).localeCompare(String(right[0]));
    expect(
      listConnectAgainMemorySpaces()
        .map((space) => [space.id, space.reason, space.account])
        .toSorted(byId),
    ).toEqual(
      [
        [restored, "not_connected_here", "fold-cloud:1"],
        [orphaned, "account_missing", null],
      ].toSorted(byId),
    );
    expect(() => setProjectMemoryAccess({ projectId: project.id, memoryId: restored, linkPolicy: "use" })).toThrow(
      expect.objectContaining({
        code: "memory_connect_again",
        message: expect.stringContaining('memory_accounts action=connect account="fold-cloud:1" space="docs-1"'),
      }),
    );
    expect(() => setProjectMemoryAccess({ projectId: project.id, memoryId: orphaned, linkPolicy: "use" })).toThrow(
      expect.objectContaining({
        code: "memory_connect_again",
        message: expect.stringContaining("Memory Accounts page"),
      }),
    );
    expect(memoryLinks()).toEqual([]);
  });
});

describe("the index the instance made", () => {
  it("is only the one recorded when the instance made it: a register or a first read records none, whatever the binding's slug", () => {
    // Bound to a project with the very slug the instance gives an index it makes,
    // which the instance did not make (memory_systems.set_fold_project binds any).
    const id = instanceSpace("team-notes", { foldProject: "team-notes-mem", foldProjectId: "project-theirs" });
    listMemorySpaces();
    const binding = { slug: "team-notes", fold_project: "team-notes-mem", fold_project_id: "project-theirs" };
    expect(readStoredMemorySpace(id)?.indexMade).toBeNull();
    expect(memorySpaceIndexMadeHere(binding)).toBe(false);
    bringInstanceMemorySpacesLevel(systemsForLevel());
    expect(memorySpaceIndexMadeHere(binding)).toBe(false);

    recordMemorySpaceIndexMade(id, "project-new");
    expect(memorySpaceIndexMadeHere({ ...binding, fold_project_id: "project-new" })).toBe(true);
    expect(memorySpaceIndexMadeHere(binding)).toBe(false);
  });

  it("is never assumed for a space the registry does not hold", () => {
    expect(memorySpaceIndexMadeHere({ slug: "nobody", fold_project: "nobody", fold_project_id: "x" })).toBe(false);
  });
});
