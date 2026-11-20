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

const reach = vi.hoisted(() => ({
  spaces: ["launch-notes"] as string[],
  access: "admin" as string | undefined,
  /** Runs while the provider proves the space: between the connect's checks and its writes. */
  onProbe: null as (() => void) | null,
}));
const COMMUNITY_PROJECT = "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f";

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
    getSpace: async (space: string) => {
      reach.onProbe?.();
      return { id: space, title: "Launch notes" };
    },
    search: async () => ({ results: [], indexing: false }),
    readFile: async () => null,
  }),
}));

vi.mock("../../knowledge/fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../knowledge/fold-client.js")>()),
  // A Fold Community server: it answers with the project's id as Fold keeps it, lower-case.
  FoldClient: class {
    async getProject() {
      reach.onProbe?.();
      return { id: COMMUNITY_PROJECT, slug: "notes", name: "Notes", provider: "local", root_path: "/srv/notes" };
    }
    async listProjects() {
      return { projects: [{ id: COMMUNITY_PROJECT, slug: "notes", name: "Notes", description: "" }], total: 1 };
    }
  },
}));

const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } =
  await import("../../player-one-db/database.js");
const { listFoldSourceProjectLinks } = await import("../../context-sources/store.js");
const { createProject, deleteProject, listProjectsForEntity } = await import("../../projects/store.js");
const { ensureContextSourceStoreReady, getSource } = await import("../../context-sources/service.js");
const { getGlobalMemoryAccess, memorySpaceProjects, setProjectMemoryAccess } =
  await import("../../memory-space-registry/attach.js");
const { listStoredMemorySpaces } = await import("../../memory-space-registry/store.js");
const { saveStoredMemoryAccount } = await import("./store.js");
const { connectMemory, connectMigratedSpace, disconnectMemory, updateMemoryConnection } = await import("./memories.js");
const { listConnectAgainMemories, listConnectedMemories } = await import("./connected.js");
const { readNamedOnlyItemIds } = await import("../../projects/knowledge-inheritance.js");

const QUERY = "https://query.fold.example";
const SPACE = "launch-notes";
const REF = { source: "vault", provider: "player-one", id: "item-1" } as const;
let scratch = "";

beforeEach(() => {
  reach.spaces = [SPACE];
  reach.access = "admin";
  reach.onProbe = null;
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
    const project = createProject({ name: "Launches" });
    const { id } = await account();
    // The project goes while the provider proves the space: past every check,
    // so the refusal comes from the attach, after the registry row and the
    // index record were made.
    let probed = false;
    reach.onProbe = () => {
      probed = true;
      deleteProject(project.id);
    };
    await expect(connectMemory({ account: id, space: SPACE, projects: [project.id] })).rejects.toMatchObject({
      code: "project_not_found",
    });
    expect(probed).toBe(true);
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(memoryRows()).toEqual([]);
    expect(
      getPlayerOneDb().prepare("SELECT count(*) AS n FROM fold_sources WHERE fold_project_id = ?").get(SPACE),
    ).toEqual({
      n: 0,
    });
  });

  it("refuses use and update in every project without its yes before anything is made", async () => {
    const { id } = await account();
    let probed = false;
    reach.onProbe = () => {
      probed = true;
    };
    await expect(
      connectMemory({ account: id, space: SPACE, everyProject: true, access: "update" }),
    ).rejects.toMatchObject({
      code: "global_write_confirmation_required",
      message: expect.stringContaining("confirmGlobalWrite: true"),
    });
    expect(probed).toBe(false);
    expect(listStoredMemorySpaces()).toEqual([]);
  });

  it("keeps the memory it already has when a reconnect that spells the space's id in upper case is refused", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const community = await saveStoredMemoryAccount({
      id: "fold-community:1",
      provider: "fold-community",
      name: "Our Fold",
      url: "https://notes.example",
      credentialRef: REF,
      place: "automatic",
      confirmed: true,
    });
    const memory = await connectMemory({ account: community.id, space: COMMUNITY_PROJECT, projects: [one.id] });
    reach.onProbe = () => {
      deleteProject(two.id);
    };

    await expect(
      connectMemory({ account: community.id, space: COMMUNITY_PROJECT.toUpperCase(), projects: [one.id, two.id] }),
    ).rejects.toMatchObject({ code: "project_not_found" });

    // The same memory, its index record and its place, as they were.
    expect(listStoredMemorySpaces()).toEqual([
      expect.objectContaining({ id: memory.id, spaceId: COMMUNITY_PROJECT, indexSource: memory.sourceId }),
    ]);
    expect(getSource(memory.sourceId)).not.toBeNull();
    expect(listConnectedMemories()).toEqual([expect.objectContaining({ id: memory.id, projectIds: [one.id] })]);
  });

  it("refuses use and update where the provider says levels and does not say the account's, before anything is made", async () => {
    const project = createProject({ name: "Launches" });
    const { id } = await account();
    reach.access = undefined;
    await expect(
      connectMemory({ account: id, space: SPACE, projects: [project.id], access: "update" }),
    ).rejects.toMatchObject({ code: "memory_level_unknown" });
    expect(listStoredMemorySpaces()).toEqual([]);
    // Connected as use, which the migration's card falls back to.
    const memory = await connectMemory({ account: id, space: SPACE, projects: [project.id], access: "use" });
    expect(memory.access).toBe("use");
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
      // Names the account that holds it, and the one step that clears it.
      message: expect.stringContaining(`from the memory account Fold (${first.id})`),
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
        // The name the caller gave, quoted, and the call that lists them.
        message: expect.stringContaining(`"${memory.id.toUpperCase()}"`),
      },
    );

    await disconnectMemory(memory.id);
    expect(listConnectedMemories()).toEqual([]);
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(memoryRows()).toEqual([]);
    expect(getSource(memory.sourceId)).toBeNull();
  });
});

/** A memory as a full restore brings it: its row and its places, and no index record, which stayed with the source. */
function restoredWithoutIndexRecord(memory: { id: string; sourceId: string }): void {
  getPlayerOneDb().prepare("UPDATE memory_spaces SET index_source = NULL WHERE id = ?").run(memory.id);
  getPlayerOneDb().prepare("DELETE FROM fold_sources WHERE id = ?").run(memory.sourceId);
}

describe("a memory kept to be connected again", () => {
  it("is connected again from its account with the places it had, and its card lists it apart until then", async () => {
    const one = createProject({ name: "One" });
    const { id } = await account();
    const memory = await connectMemory({
      account: id,
      space: SPACE,
      projects: [one.id],
      everyProject: true,
      access: "update",
      confirmGlobalWrite: true,
    });
    // As a full restore leaves it: the row and its places, no index record.
    restoredWithoutIndexRecord(memory);
    expect(listConnectedMemories()).toEqual([]);
    expect(listConnectAgainMemories()).toEqual([
      expect.objectContaining({ id: memory.id, reason: "not_connected_here", projectIds: [one.id] }),
    ]);
    await expect(updateMemoryConnection({ source: memory.id, projects: [one.id] })).rejects.toMatchObject({
      code: "memory_connect_again",
    });

    // Its every-project use and update was given its yes already, and is kept without asking again.
    const again = await connectMemory({ account: id, space: SPACE });
    expect(again).toMatchObject({ id: memory.id, projectIds: [one.id], everyProject: true, access: "update" });
    expect(getGlobalMemoryAccess(memory.id)).toEqual({ enabled: true, linkPolicy: "manage" });
    expect(listConnectAgainMemories()).toEqual([]);
  });

  it("is removed whole with its places", async () => {
    const one = createProject({ name: "One" });
    const { id } = await account();
    const memory = await connectMemory({ account: id, space: SPACE, projects: [one.id] });
    restoredWithoutIndexRecord(memory);
    await disconnectMemory(memory.id);
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(memoryRows()).toEqual([]);
  });
});

describe("a connected memory's knowledge setting, through memory_accounts", () => {
  it("sets how one project searches it, the Knowledge page's control for the main agent", async () => {
    const one = createProject({ name: "One" });
    const { id } = await account();
    const memory = await connectMemory({ account: id, space: SPACE, projects: [one.id] });
    await updateMemoryConnection({ source: memory.id, project: one.id, searchMode: "named" });
    expect([...readNamedOnlyItemIds(one.id, "memory")]).toEqual([memory.id]);
    expect(memorySpaceProjects(memory.id)).toEqual([{ projectId: one.id, linkPolicy: "use" }]);
    await expect(
      updateMemoryConnection({ source: memory.id, project: "no-such-project", searchMode: "auto" }),
    ).rejects.toMatchObject({ code: "project_not_found" });
  });
});
