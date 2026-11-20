/**
 * Connecting a memory from an account through the one registry of memory
 * spaces (section 10): its row is the registry's, one for each provider and
 * space id; it is attached by the one attach path, by its registry id, with
 * `update` as `manage`; a half-made memory is taken away whole; a project that
 * does not exist is refused before anything is written; and a space another
 * account holds, or a level the provider gives as Viewer, is refused. Through
 * the real stores (1p.db, orchestration.db); only the network and the vault
 * are stood in for.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reach = vi.hoisted(() => ({ spaces: ["launch-notes"] as string[], access: "admin" }));

vi.mock("../../knowledge/fold-source-credentials.js", () => ({
  linkFoldSourceCredential: async () => ({ grantCreated: true }),
  revokeFoldSourceCredentialGrant: async () => true,
  withFoldSourceCredential: async (_id: string, _ref: unknown, _project: unknown, use: (token: string) => unknown) =>
    use("test-token"),
  hasFoldSourceCredential: async () => true,
  listFoldSourceCredentialIds: async () => new Set<string>(),
  deleteFoldSourceCredential: async () => true,
  readFoldSourceCredentialItem: async () => null,
}));

vi.mock("../../knowledge/fold-spaces/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../knowledge/fold-spaces/client.js")>()),
  createFoldSpacesClient: () => ({
    listSpaces: async () =>
      reach.spaces.map((id) => ({
        id,
        title: "Launch notes",
        summary: "",
        access: reach.access,
        organization: "Rose Bakery",
        organizationId: "org-1",
        via: "owner",
      })),
    getSpace: async (space: string) => ({ id: space, title: "Launch notes" }),
    search: async () => ({ results: [], indexing: false }),
    readFile: async () => null,
  }),
}));

const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } =
  await import("../../player-one-db/database.js");
const { listFoldSourceProjectLinks } = await import("../../context-sources/store.js");
const { createProject, listProjectsForEntity } = await import("../../projects/store.js");
const { ensureContextSourceStoreReady, getSource } = await import("../../context-sources/service.js");
const { getGlobalMemoryAccess, memorySpaceProjects, setProjectMemoryAccess } =
  await import("../../memory-space-registry/attach.js");
const { listStoredMemorySpaces } = await import("../../memory-space-registry/store.js");
const { saveStoredMemoryAccount } = await import("./store.js");
const { connectMemory, connectMigratedSpace, disconnectMemory, updateMemoryConnection } = await import("./memories.js");
const { listConnectedMemories } = await import("./connected.js");

const QUERY = "https://query.fold.example";
const SPACE = "launch-notes";
const REF = { source: "vault", provider: "player-one", id: "item-1" } as const;
let scratch = "";

beforeEach(() => {
  reach.spaces = [SPACE];
  reach.access = "admin";
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-connect-registry-"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  ensureContextSourceStoreReady();
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

function account(id = "fold-cloud:1", url = QUERY) {
  return saveStoredMemoryAccount({
    id,
    provider: "fold-cloud",
    name: "Fold",
    url,
    credentialRef: REF,
    place: "automatic",
    confirmed: true,
  });
}

function memoryRows() {
  return getPlayerOneDb()
    .prepare("SELECT entity_id, project_id, access FROM project_links WHERE entity_type = 'memory'")
    .all();
}

describe("connecting a memory from an account", () => {
  it("records one registry row and attaches it by its registry id, update as manage, with no source edge", async () => {
    const project = createProject({ name: "Launches" });
    const { id } = await account();
    const memory = await connectMemory({
      account: id,
      space: SPACE,
      title: "Launch notes",
      projects: [project.id],
      access: "update",
    });

    expect(listStoredMemorySpaces()).toEqual([
      expect.objectContaining({
        id: memory.id,
        kind: "connected",
        provider: "fold-cloud",
        spaceId: SPACE,
        account: id,
      }),
    ]);
    expect(memorySpaceProjects(memory.id)).toEqual([{ projectId: project.id, linkPolicy: "manage" }]);
    expect(listFoldSourceProjectLinks(memory.sourceId)).toEqual([]);
    expect(memory).toMatchObject({ access: "update", everyProject: false, projectIds: [project.id] });
  });

  it("keeps what the account holds on the space, the level and who pays, with the registry row", async () => {
    const project = createProject({ name: "Launches" });
    const { id } = await account();
    const memory = await connectMemory({ account: id, space: SPACE, projects: [project.id] });
    expect(memory.held).toMatchObject({ level: "admin", payer: "you", levelLabel: "Admin" });
  });

  it("reconnects a space it connected itself, as an update of the same row, keeping the migration's yes", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const { id } = await account();
    const sourceId = await connectMigratedSpace({
      account: await account(),
      space: SPACE,
      title: "Launch notes",
      projects: [one.id],
      everyProject: false,
    });
    const again = await connectMemory({ account: id, space: SPACE, projects: [two.id] });

    expect(again.sourceId).toBe(sourceId);
    expect(listStoredMemorySpaces()).toHaveLength(1);
    expect(listStoredMemorySpaces()[0]?.yes).toBe("migrated");
    expect(again.use).toBe("account");
    expect(again.projectIds).toEqual([two.id]);
  });

  it("refuses a project that does not exist before anything is written", async () => {
    const { id } = await account();
    await expect(connectMemory({ account: id, space: SPACE, projects: ["no-such-project"] })).rejects.toMatchObject({
      code: "project_not_found",
    });
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(memoryRows()).toEqual([]);
  });

  it("takes a half-made memory away whole when its places cannot be attached", async () => {
    const { id } = await account();
    // Use and update in every project needs its own yes; without it nothing is left behind.
    await expect(
      connectMemory({ account: id, space: SPACE, everyProject: true, access: "update" }),
    ).rejects.toMatchObject({ code: "global_write_confirmation_required" });
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(memoryRows()).toEqual([]);
    expect(
      getPlayerOneDb().prepare("SELECT count(*) AS n FROM fold_sources WHERE fold_project_id = ?").get(SPACE),
    ).toEqual({
      n: 0,
    });
  });

  it("uses it in every project with the caller's yes to use and update there", async () => {
    const { id } = await account();
    const memory = await connectMemory({
      account: id,
      space: SPACE,
      everyProject: true,
      access: "update",
      confirmGlobalWrite: true,
    });
    expect(getGlobalMemoryAccess(memory.id)).toEqual({ enabled: true, linkPolicy: "manage" });
    expect(memory).toMatchObject({ everyProject: true, access: "update", projectIds: [] });
  });

  it("refuses use and update where the account holds Viewer, naming the level and the layer", async () => {
    const project = createProject({ name: "Launches" });
    const { id } = await account();
    reach.access = "read";
    await expect(
      connectMemory({ account: id, space: SPACE, projects: [project.id], access: "update" }),
    ).rejects.toMatchObject({ code: "memory_level_too_low", message: expect.stringContaining("Viewer") });
    expect(listStoredMemorySpaces()).toEqual([]);
  });
});

describe("a space another account holds", () => {
  it("is refused to a second account at another address, and the first keeps it", async () => {
    const project = createProject({ name: "Launches" });
    const first = await account("fold-cloud:1", QUERY);
    const memory = await connectMemory({ account: first.id, space: SPACE, projects: [project.id] });
    const second = await account("fold-cloud:2", "https://fold-again.example");

    await expect(connectMemory({ account: second.id, space: SPACE, projects: [project.id] })).rejects.toMatchObject({
      code: "memory_space_already_connected",
    });
    expect(listStoredMemorySpaces()).toEqual([expect.objectContaining({ id: memory.id, account: first.id })]);
  });
});

describe("changing where a connected memory is used", () => {
  it("keeps each link's own access when the change names none, and never raises one", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const three = createProject({ name: "Three" });
    const { id } = await account();
    const memory = await connectMemory({ account: id, space: SPACE, projects: [one.id], access: "update" });
    // Attached to a second project as use, from the Knowledge page.
    setProjectMemoryAccess({ projectId: two.id, memoryId: memory.id, linkPolicy: "use" });

    await updateMemoryConnection({ source: memory.id, projects: [one.id, two.id, three.id] });
    expect(memorySpaceProjects(memory.id).toSorted((a, b) => a.projectId.localeCompare(b.projectId))).toEqual(
      [
        { projectId: one.id, linkPolicy: "manage" },
        { projectId: two.id, linkPolicy: "use" },
        { projectId: three.id, linkPolicy: "use" },
      ].toSorted((a, b) => a.projectId.localeCompare(b.projectId)),
    );
  });

  it("refuses use and update in every project without the yes, and changes nothing first", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const { id } = await account();
    const memory = await connectMemory({ account: id, space: SPACE, projects: [one.id], access: "use" });

    await expect(
      updateMemoryConnection({ source: memory.id, projects: [two.id], everyProject: true, access: "update" }),
    ).rejects.toMatchObject({ code: "global_write_confirmation_required" });
    expect(memorySpaceProjects(memory.id)).toEqual([{ projectId: one.id, linkPolicy: "use" }]);
    expect(getGlobalMemoryAccess(memory.id)).toEqual({ enabled: false, linkPolicy: "use" });
  });
});

describe("changing and disconnecting a connected memory", () => {
  it("takes either its registry id or its source id, and a name that differs only by case names nothing", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const { id } = await account();
    const memory = await connectMemory({ account: id, space: SPACE, projects: [one.id] });

    await updateMemoryConnection({ source: memory.sourceId, projects: [two.id] });
    expect(listProjectsForEntity("memory", memory.id).map((linked) => linked.id)).toEqual([two.id]);
    await expect(updateMemoryConnection({ source: memory.id.toUpperCase(), projects: [one.id] })).rejects.toMatchObject(
      {
        code: "memory_not_found",
      },
    );

    await disconnectMemory(memory.id);
    expect(listConnectedMemories()).toEqual([]);
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(memoryRows()).toEqual([]);
    expect(getSource(memory.sourceId)).toBeNull();
  });
});
