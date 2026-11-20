/**
 * Connecting a fold space through the real Fold sources store (1p.db): a fold
 * space is kept under its own id (`docs-vgeipx2t`), which Fold makes once and
 * never changes, while a Fold Community project is kept only under its UUID.
 * Both ways in are covered: the Fold Sources connect and a memory connected
 * from a memory account. Then the search's source policy, on the same rows:
 * the memory goes by the name its card shows, and a call that names it, by
 * that name or its source id, searches it. Only the network and the vault
 * are stood in for.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../knowledge/fold-source-credentials.js", () => ({
  linkFoldSourceCredential: async () => ({ grantCreated: true }),
  revokeFoldSourceCredentialGrant: async () => true,
  withFoldSourceCredential: async (_id: string, _ref: unknown, _project: unknown, use: (token: string) => unknown) =>
    use("test-token"),
  hasFoldSourceCredential: async () => true,
  listFoldSourceCredentialIds: async () => new Set<string>(),
  deleteFoldSourceCredential: async () => true,
}));

vi.mock("../../knowledge/fold-spaces/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../knowledge/fold-spaces/client.js")>()),
  createFoldSpacesClient: () => ({
    listSpaces: async () => [
      {
        id: "docs-vgeipx2t",
        title: "Docs",
        summary: "",
        access: "admin",
        organization: "",
        organizationId: "",
        via: "owner",
      },
    ],
    getSpace: async (space: string) => ({ id: space, title: "Docs" }),
    search: async () => ({ results: [], indexing: false }),
    readFile: async () => null,
  }),
}));

const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { createOrPromoteManualFoldSource, findFoldSourceByIdentity, listFoldSourceProjectLinks } =
  await import("../../context-sources/store.js");
const { createProject, listProjectsForEntity } = await import("../../projects/store.js");
const { ensureContextSourceStoreReady } = await import("../../context-sources/service.js");
const { getFoldSourcesService } = await import("../../knowledge/fold-sources/default-service.js");
const { foldSourcesRefusal } = await import("../../knowledge/fold-sources/store-errors.js");
const { saveStoredMemoryAccount } = await import("./store.js");
const { connectMemory } = await import("./memories.js");
const { resolvePolicySources } = await import("../../search/sources/policy.js");

const QUERY = "https://query.fold.example";
const SPACE = "docs-vgeipx2t";
const REF = { source: "vault", provider: "player-one", id: "item-1" } as const;
let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-connect-"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
  // As boot does: the one-time import from the old store runs before any source is written.
  ensureContextSourceStoreReady();
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("the durable id a Fold source is kept under", () => {
  it("keeps a fold space under its own id, and a Fold Community project only under its UUID", () => {
    const space = createOrPromoteManualFoldSource({
      name: "Docs",
      endpointUrl: QUERY,
      foldProjectId: SPACE,
      config: { slug: SPACE, backend: "fold-spaces", space: SPACE, queryUrl: QUERY },
    });
    expect(space.foldProjectId).toBe(SPACE);

    let refusal: unknown;
    try {
      createOrPromoteManualFoldSource({ name: "Docs", endpointUrl: "https://fold.example.org", foldProjectId: SPACE });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(Error);
    // What a page shows for it is a sentence, never the code.
    const shown = foldSourcesRefusal(refusal, "fold_sources_failed");
    expect(shown.code).toBe("fold_source_project_id_invalid");
    expect(shown.message).not.toContain("fold_source_project_id_invalid");
  });
});

describe("connecting a fold space", () => {
  it("connects through the Fold Sources service and keeps the space's id", async () => {
    const project = createProject({ name: "Docs readers" });
    const service = await getFoldSourcesService();
    const { source } = await service.create(
      {
        project: project.id,
        displayName: "Docs",
        backend: "fold-spaces",
        endpointUrl: QUERY,
        foldProjectId: SPACE,
        credentialRef: REF,
        linkToProject: true,
      },
      { actor: "ui" },
    );
    expect(source).toMatchObject({ backend: "fold-spaces", foldProjectId: SPACE, linkedToProject: true });
    expect(findFoldSourceByIdentity(QUERY, SPACE)?.id).toBe(source.id);
  });

  it("connects from a memory account to a project, as use", async () => {
    const project = createProject({ name: "Launches" });
    const account = await saveStoredMemoryAccount({
      id: "fold-cloud:1",
      provider: "fold-cloud",
      name: "Fold",
      url: QUERY,
      credentialRef: REF,
      place: "when-picked",
      confirmed: true,
    });
    const memory = await connectMemory({ account: account.id, space: SPACE, title: "Docs", projects: [project.id] });
    expect(memory).toMatchObject({
      // Its memory space ref (Frank, 2026-11-20), never the older `fold:<id>` tag beside it.
      ref: `fold-space:${SPACE}`,
      space: SPACE,
      access: "use",
      everyProject: false,
      projectIds: [project.id],
      account: { id: account.id, place: "when-picked" },
    });
    // Attached as a memory space, by its registry id: its index record has no project edge of its own.
    expect(listFoldSourceProjectLinks(memory.sourceId)).toEqual([]);
    expect(listProjectsForEntity("memory", memory.id).map((linked) => linked.id)).toEqual([project.id]);
  });
});

describe("searching a memory connected from an account set to only when you pick it", () => {
  it("waits for a pick under the card's name, and is searched when a call names it either way", async () => {
    const project = createProject({ name: "Launches" });
    const account = await saveStoredMemoryAccount({
      id: "fold-cloud:1",
      provider: "fold-cloud",
      name: "Fold",
      url: QUERY,
      credentialRef: REF,
      place: "when-picked",
      confirmed: true,
    });
    const memory = await connectMemory({ account: account.id, space: SPACE, title: "Docs", projects: [project.id] });
    expect(memory.ref).toBe(`fold-space:${SPACE}`);
    expect(memory.sourceId).not.toBe(memory.ref);

    const unnamed = resolvePolicySources("main", {}, project.id, { kind: "agent" });
    if (unnamed.kind !== "allowed") {
      throw new Error(unnamed.text);
    }
    expect(unnamed.waitingForPick).toEqual([memory.ref]);
    expect(unnamed.foldSources.map((source) => source.id)).not.toContain(memory.sourceId);

    for (const name of [memory.ref, memory.sourceId]) {
      const named = resolvePolicySources("main", { sources: [name] }, project.id, { kind: "agent" });
      if (named.kind !== "allowed") {
        throw new Error(named.text);
      }
      expect(named.sourceNote).toBeUndefined();
      expect(named.ignoredSourceIds).toEqual([]);
      expect(named.foldSources.map((source) => source.id)).toContain(memory.sourceId);
      expect([...named.namedSourceIds]).toEqual([memory.sourceId]);
      expect([...named.pickedSourceIds]).toEqual([memory.sourceId]);
      expect(named.waitingForPick).toEqual([]);
      expect(named.sourceRefs.get(memory.sourceId)).toBe(memory.ref);
    }
  });
});
