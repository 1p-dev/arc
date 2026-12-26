/**
 * A space is connected once (memory-space-providers, section 06): its
 * identity is its provider and the id the provider gave it, whatever address
 * it was added at. A second way to it is refused both ways, naming the first
 * and the step that clears it. An instance that already holds both is told on
 * the memory's card, and search shows each note once. A copy of a Memory
 * Space into a space something else reaches is refused before it starts,
 * since its last step is that connect. Through the real Fold sources store
 * (1p.db); only the network and the vault are stood in for.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reach = vi.hoisted(() => ({ spaces: ["docs-vgeipx2t"] as string[] }));

vi.mock("../../knowledge/fold-source-credentials.js", () => ({
  linkFoldSourceCredential: async () => ({ grantCreated: true }),
  revokeFoldSourceCredentialGrant: async () => true,
  withFoldSourceCredential: async (_id: string, _ref: unknown, _project: unknown, use: (token: string) => unknown) =>
    use("test-token"),
  hasFoldSourceCredential: async () => true,
  listFoldSourceCredentialIds: async () => new Set<string>(),
  deleteFoldSourceCredential: async () => true,
  // The key the operator typed in the agent's form card just now, which the agent-key rule takes.
  readFoldSourceCredentialItem: async () => ({
    id: "captured-pat",
    status: "active",
    createdAt: Date.now(),
    metadata: {
      kind: "api-key",
      title: "Fold token",
      tags: [],
      aliases: [],
      provenance: { sourceType: "user-prompt", consumers: ["main"] },
    },
  }),
}));

vi.mock("../../knowledge/fold-spaces/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../knowledge/fold-spaces/client.js")>()),
  createFoldSpacesClient: () => ({
    listSpaces: async () =>
      reach.spaces.map((id) => ({
        id,
        title: "Docs",
        summary: "",
        access: "admin",
        organization: "",
        organizationId: "",
        via: "owner",
      })),
    getSpace: async (space: string) => ({ id: space, title: "Docs" }),
    search: async () => ({ results: [], indexing: false }),
    readFile: async () => null,
  }),
}));

const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { createOrPromoteManualFoldSource } = await import("../../context-sources/store.js");
const { createProject } = await import("../../projects/store.js");
const { ensureContextSourceStoreReady, listSources } = await import("../../context-sources/service.js");
const { getFoldSourcesService } = await import("../../knowledge/fold-sources/default-service.js");
const { saveStoredMemoryAccount } = await import("./store.js");
const { connectMemory } = await import("./memories.js");
const { copyTargetRefusal } = await import("./twins.js");
const { copyRequestOf } = await import("../copy-request.js");
const { listMemoryAccountSpaces } = await import("./service.js");
const { listConnectedMemories } = await import("./connected.js");
const { foldSourceTag } = await import("../../search/sources/refs.js");
const { deduplicateResults } = await import("../../search/context-search-rank.js");

const QUERY = "https://query.fold.example";
/** The same Fold, as an agent typed its address another way. */
const OTHER_SPELLING = "https://fold-query.example";
const SPACE = "docs-vgeipx2t";
const REF = { source: "vault", provider: "player-one", id: "item-1" } as const;
let scratch = "";

beforeEach(() => {
  reach.spaces = [SPACE];
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-connect-once-"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
  ensureContextSourceStoreReady();
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

function foldAccount() {
  return saveStoredMemoryAccount({
    id: "fold-cloud:1",
    provider: "fold-cloud",
    name: "Fold",
    url: QUERY,
    credentialRef: REF,
    place: "automatic",
    confirmed: true,
  });
}

async function plainSource(projectId: string, endpointUrl = OTHER_SPELLING) {
  const service = await getFoldSourcesService();
  return service.create(
    {
      project: projectId,
      displayName: "Agent's docs",
      backend: "fold-spaces",
      endpointUrl,
      foldProjectId: SPACE,
      credentialRef: REF,
      linkToProject: true,
    },
    { actor: "main", callerAgentId: "main" },
  );
}

describe("connecting a space from an account while a plain Fold source reaches it", () => {
  it("is refused at any address, naming the source and the step that removes it", async () => {
    const project = createProject({ name: "Launches" });
    const { source } = await plainSource(project.id);
    const account = await foldAccount();

    const refused = connectMemory({ account: account.id, space: SPACE, projects: [project.id] });
    await expect(refused).rejects.toMatchObject({ code: "memory_space_already_connected" });
    await expect(refused).rejects.toThrow(/Agent's docs/);
    await expect(refused).rejects.toThrow(new RegExp(`fold_sources action=delete id=${source.id}`));
    expect(listConnectedMemories()).toEqual([]);
  });

  it("is listed with the refusal connecting it would answer with, for the Add an account dialog to show as it is", async () => {
    const project = createProject({ name: "Launches" });
    const { source } = await plainSource(project.id);
    const account = await foldAccount();
    let refusal = "";
    await connectMemory({ account: account.id, space: SPACE, projects: [project.id] }).catch((error: Error) => {
      refusal = error.message;
    });

    const [space] = await listMemoryAccountSpaces(account.id);
    expect(space?.connectedHere).toEqual([expect.objectContaining({ sourceId: source.id, manual: true, refusal })]);
    expect(refusal).toContain(`fold_sources action=delete id=${source.id}`);
  });
});

describe("connecting a space again from the account that holds it", () => {
  it("is listed as allowed, with no refusal, and goes ahead", async () => {
    const project = createProject({ name: "Launches" });
    const account = await foldAccount();
    const memory = await connectMemory({ account: account.id, space: SPACE, title: "Docs", projects: [project.id] });

    const [space] = await listMemoryAccountSpaces(account.id);
    expect(space?.connectedHere).toEqual([
      expect.objectContaining({ connectAgain: expect.stringContaining(memory.ref) }),
    ]);
    expect(space?.connectedHere?.[0]).not.toHaveProperty("refusal");
    expect(space?.keeps).toEqual({ projectIds: [project.id], everyProject: false });
    await expect(connectMemory({ account: account.id, space: SPACE })).resolves.toMatchObject({ id: memory.id });
  });
});

describe("making a plain Fold source for a space an account holds", () => {
  it("is refused while a memory connected from the account reaches it, at any address", async () => {
    const project = createProject({ name: "Launches" });
    const account = await foldAccount();
    const memory = await connectMemory({ account: account.id, space: SPACE, title: "Docs", projects: [project.id] });

    await expect(plainSource(project.id)).rejects.toMatchObject({
      code: "source_is_connected_memory",
      message: expect.stringContaining(memory.ref),
    });
    expect(listSources().filter((source) => source.foldProjectId === SPACE)).toHaveLength(1);
  });

  it("is refused while an account's key reaches it, and says to connect it from the account", async () => {
    const project = createProject({ name: "Launches" });
    await foldAccount();

    await expect(plainSource(project.id)).rejects.toMatchObject({
      code: "source_reached_by_account",
      message: expect.stringContaining("Fold"),
    });
  });

  it("goes ahead for a space no account reaches", async () => {
    const project = createProject({ name: "Launches" });
    await foldAccount();
    reach.spaces = ["another-space"];

    await expect(plainSource(project.id)).resolves.toMatchObject({ source: { foldProjectId: SPACE } });
  });
});

describe("an instance that already holds both", () => {
  it("names the plain source on the memory's card, with the step that removes it", async () => {
    const project = createProject({ name: "Launches" });
    const account = await foldAccount();
    const memory = await connectMemory({ account: account.id, space: SPACE, title: "Docs", projects: [project.id] });
    // As an instance made before the rule holds it: a plain source written straight to the store.
    const plain = createOrPromoteManualFoldSource({
      name: "Agent's docs",
      endpointUrl: OTHER_SPELLING,
      foldProjectId: SPACE,
      config: { slug: SPACE, backend: "fold-spaces", space: SPACE, queryUrl: OTHER_SPELLING },
    });

    const [card] = listConnectedMemories();
    expect(card?.sourceId).toBe(memory.sourceId);
    expect(card?.doubledBy).toEqual([
      expect.objectContaining({
        sourceId: plain.id,
        name: "Agent's docs",
        manual: true,
        step: expect.stringContaining(`fold_sources action=delete id=${plain.id}`),
      }),
    ]);
  });

  it("shows each note once in a search, since both sources carry the space's one tag", async () => {
    const project = createProject({ name: "Launches" });
    const account = await foldAccount();
    await connectMemory({ account: account.id, space: SPACE, title: "Docs", projects: [project.id] });
    createOrPromoteManualFoldSource({
      name: "Agent's docs",
      endpointUrl: OTHER_SPELLING,
      foldProjectId: SPACE,
      config: { slug: SPACE, backend: "fold-spaces", space: SPACE, queryUrl: OTHER_SPELLING },
    });

    const reaching = listSources().filter((source) => source.foldProjectId === SPACE);
    expect(reaching).toHaveLength(2);
    const tags = new Set(reaching.map((source) => foldSourceTag(source)));
    expect([...tags]).toEqual([`fold:${SPACE}`]);
    const note = {
      path: "inbox/venue.md:1-4",
      filePath: "inbox/venue.md",
      snippet: "The venue is booked.",
      score: 0.8,
    };
    const shown = deduplicateResults(reaching.map((source) => ({ ...note, provider: foldSourceTag(source) })));
    expect(shown).toHaveLength(1);
  });
});

describe("copying a Memory Space into a space something else reaches here", () => {
  it("is refused as the request comes in, naming the source and its step, before a card is raised or a file sent", async () => {
    const project = createProject({ name: "Launches" });
    const { source } = await plainSource(project.id);
    const account = await foldAccount();

    const refused = copyRequestOf({ space: "launches", account: account.id, target: SPACE, projects: [project.id] });
    await expect(refused).rejects.toMatchObject({ code: "copy_target_already_connected" });
    await expect(refused).rejects.toThrow(new RegExp(`fold_sources action=delete id=${source.id}`));
  });

  it("goes ahead into a space this account already connects, and not from another account", async () => {
    const project = createProject({ name: "Launches" });
    const account = await foldAccount();
    await connectMemory({ account: account.id, space: SPACE, title: "Docs", projects: [project.id] });

    expect(copyTargetRefusal(account.provider, account.id, SPACE)).toBeNull();
    const other = copyTargetRefusal(account.provider, "fold-cloud:2", SPACE);
    expect(other).toMatchObject({ code: "copy_target_already_connected" });
    expect(other?.message).toContain("memory_accounts action=disconnect");
  });
});
