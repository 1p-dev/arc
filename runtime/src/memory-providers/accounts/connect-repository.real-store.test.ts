/**
 * Linking a Fold Community project that indexes a git repository (Frank,
 * 2026-11-20, rulings 1 to 3 for repository spaces): the connect reads the
 * repository from the account's listing and records a repository space, the
 * same through the tool and the pages, which share it; its links are searched
 * only when named by default; it takes use and update where a plain project
 * on the same account does not; a plain Fold source already reaching the
 * project refuses it with the step that clears it, both ways; the save route
 * names it under its repository's save system only where it is attached with
 * manage; disconnecting it deletes nothing at Fold; and a connect whose
 * listing does not say whether the project is a repository is refused with
 * nothing written. Through the real
 * stores; only the network, the vault and the agent's sandbox check are
 * stood in for.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPO_PROJECT = "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f";
const PLAIN_PROJECT = "0b9c6a51-1f0e-4f0a-9d7e-2c1f9e8b7a6d";
const fold = vi.hoisted(() => ({ deleted: [] as string[], listFails: false }));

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

vi.mock("../../knowledge/fold-client.js", async (importOriginal) => {
  const projects = [
    {
      id: "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f",
      slug: "arc",
      name: "Arc",
      description: "",
      provider: "github",
      root_path: "/data/repos/arc",
      remote_owner: "example-org",
      remote_repo: "arc",
      remote_branch: "main",
    },
    { id: "0b9c6a51-1f0e-4f0a-9d7e-2c1f9e8b7a6d", slug: "notes", name: "Notes", provider: "local", root_path: "/srv" },
  ];
  return {
    ...(await importOriginal<typeof import("../../knowledge/fold-client.js")>()),
    FoldClient: class {
      async getProject(ref: string) {
        return projects.find((project) => project.id === ref.toLowerCase()) ?? projects[0];
      }
      async listProjects() {
        if (fold.listFails) {
          throw new Error("connection reset");
        }
        return { projects, total: projects.length };
      }
      async deleteProject(id: string) {
        fold.deleted.push(id);
      }
    },
  };
});

vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/policy/local-resource-principal.js")>()),
  agentHasLocalResourcePrincipal: () => true,
}));

const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { createProject } = await import("../../projects/store.js");
const { ensureContextSourceStoreReady, getSource, listSources } = await import("../../context-sources/service.js");
const { getFoldSourcesService } = await import("../../knowledge/fold-sources/default-service.js");
const { listStoredMemorySpaces } = await import("../../memory-space-registry/store.js");
const { readNamedOnlyMemoryIds } = await import("../../memory-space-registry/repository-search.js");
const { exportKnowledgeSettings } = await import("../../projects/knowledge-settings.js");
const { saveRoute } = await import("../../memory-save/route.js");
const { saveStoredMemoryAccount } = await import("./store.js");
const { connectMemory, disconnectMemory, updateMemoryConnection } = await import("./memories.js");
const { connectedSaveMemories } = await import("./connected.js");
const { listMemoryAccountSpaces } = await import("./service.js");

const SERVER = "https://fold.example.com";
const REF = { source: "vault", provider: "player-one", id: "item-1" } as const;
const REPOSITORY = { owner: "example-org", repo: "arc", branch: "main" };
let scratch = "";

beforeEach(() => {
  fold.deleted = [];
  fold.listFails = false;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-connect-repository-"));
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

function communityAccount() {
  return saveStoredMemoryAccount({
    id: "fold-community:1",
    provider: "fold-community",
    name: "Our Fold",
    url: SERVER,
    credentialRef: REF,
    place: "automatic",
    confirmed: true,
  });
}

async function codeOf(work: Promise<unknown>): Promise<string | null> {
  try {
    await work;
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "no code";
  }
}

describe("linking a Fold Community project that indexes a repository", () => {
  it("lists the project with its repository, and connects it as a repository space with its facts", async () => {
    const project = createProject({ name: "Arc work" });
    const { id } = await communityAccount();
    expect((await listMemoryAccountSpaces(id)).find((space) => space.id === REPO_PROJECT)?.repository).toEqual(
      REPOSITORY,
    );

    const memory = await connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id] });
    expect(memory).toMatchObject({ kind: "repository", repository: REPOSITORY, takesSaves: true });
    // Its index record is the one the connect made; its Fold project stays adopted (disconnecting deletes nothing at Fold).
    expect(listStoredMemorySpaces()).toEqual([
      expect.objectContaining({
        id: memory.id,
        kind: "repository",
        repository: REPOSITORY,
        indexMade: memory.sourceId,
      }),
    ]);
  });

  it("is searched only when named in each project it joins, until the operator switches one, stored as automatic outright", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const { id } = await communityAccount();
    const memory = await connectMemory({ account: id, space: REPO_PROJECT, projects: [one.id] });
    expect(readNamedOnlyMemoryIds(one.id).has(memory.id)).toBe(true);
    expect(exportKnowledgeSettings()).toEqual([]);

    await updateMemoryConnection({ source: memory.id, project: one.id, searchMode: "auto" });
    await updateMemoryConnection({ source: memory.id, projects: [one.id, two.id] });
    expect(exportKnowledgeSettings()).toEqual([
      expect.objectContaining({ projectId: one.id, itemId: memory.id, searchMode: "auto" }),
    ]);
    expect(readNamedOnlyMemoryIds(one.id).has(memory.id)).toBe(false);
    expect(readNamedOnlyMemoryIds(two.id).has(memory.id)).toBe(true);
  });

  it("is connected again from its account as the same repository space, its own index record taken again", async () => {
    const project = createProject({ name: "Arc work" });
    const { id } = await communityAccount();
    const first = await connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id] });
    const again = await connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id] });
    expect(again).toMatchObject({ id: first.id, kind: "repository", sourceId: first.sourceId, repository: REPOSITORY });
    expect(listStoredMemorySpaces()).toHaveLength(1);
  });

  it("takes use and update, which a plain project on the same account is refused, naming the code", async () => {
    const project = createProject({ name: "Arc work" });
    const { id } = await communityAccount();
    const memory = await connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id], access: "update" });
    expect(memory).toMatchObject({ access: "update", savesFromAgents: true });
    expect(
      await codeOf(connectMemory({ account: id, space: PLAIN_PROJECT, projects: [project.id], access: "update" })),
    ).toBe("memory_takes_no_saves");
    expect(listStoredMemorySpaces().map((space) => space.kind)).toEqual(["repository"]);
  });
});

// Frank, 2026-11-20: a connect whose account's listing fails to say whether
// the project is a repository refuses, rather than connecting a repository as
// a plain project searched in every search.
describe("a connect whose listing does not say whether the project is a repository", () => {
  async function refusalOf(work: Promise<unknown>): Promise<{ code?: string; message?: string }> {
    try {
      await work;
    } catch (error) {
      return error as { code?: string; message?: string };
    }
    throw new Error("the connect was not refused");
  }

  it("is refused when the list does not come back, saying to try again in a minute, and writes nothing", async () => {
    const project = createProject({ name: "Arc work" });
    const { id } = await communityAccount();
    const sourcesBefore = listSources().map((source) => source.id);
    fold.listFails = true;
    const refusal = await refusalOf(connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id] }));
    expect(refusal.code).toBe("memory_space_kind_unread");
    expect(refusal.message).toContain("fold.example.com");
    expect(refusal.message).toContain(REPO_PROJECT);
    expect(refusal.message).toMatch(/nothing was connected\. Try again in a minute\.$/);
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(listSources().map((source) => source.id)).toEqual(sourcesBefore);
    expect(exportKnowledgeSettings()).toEqual([]);

    fold.listFails = false;
    expect(await connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id] })).toMatchObject({
      kind: "repository",
    });
  });

  it("is refused when the list does not name the project, with the step that finds its id", async () => {
    const project = createProject({ name: "Arc work" });
    const { id } = await communityAccount();
    const unlisted = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
    const refusal = await refusalOf(connectMemory({ account: id, space: unlisted, projects: [project.id] }));
    expect(refusal.code).toBe("memory_space_kind_unread");
    expect(refusal.message).toContain("memory_accounts action=spaces");
    expect(listStoredMemorySpaces()).toEqual([]);
  });
});

describe("a plain Fold source that already reaches the project", () => {
  it("refuses the link with the one step that clears it", async () => {
    const project = createProject({ name: "Arc work" });
    const service = await getFoldSourcesService();
    const { source } = await service.create(
      {
        project: project.id,
        displayName: "Arc code",
        endpointUrl: "https://fold-other.example.com",
        foldProjectId: REPO_PROJECT,
        credentialRef: REF,
        linkToProject: true,
      },
      { actor: "ui" },
    );
    const { id } = await communityAccount();
    let refusal: { code?: string; message?: string } = {};
    try {
      await connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id] });
    } catch (error) {
      refusal = error as typeof refusal;
    }
    expect(refusal.code).toBe("memory_space_already_connected");
    expect(refusal.message).toContain(`fold_sources action=delete id=${source.id} confirm=${source.id}`);
    expect(listStoredMemorySpaces()).toEqual([]);
  });

  it("is refused once the project is linked as a repository space, naming the memory", async () => {
    const project = createProject({ name: "Arc work" });
    const { id } = await communityAccount();
    const memory = await connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id] });
    const service = await getFoldSourcesService();
    let refusal: { code?: string; message?: string } = {};
    try {
      await service.create(
        {
          project: project.id,
          displayName: "Arc code",
          endpointUrl: "https://fold-other.example.com",
          foldProjectId: REPO_PROJECT,
          credentialRef: REF,
          linkToProject: true,
        },
        { actor: "ui" },
      );
    } catch (error) {
      refusal = error as typeof refusal;
    }
    expect(refusal.code).toBe("source_is_connected_memory");
    expect(refusal.message).toContain(`memory_accounts action=update source=${memory.sourceId}`);
  });
});

describe("saving to a repository space", () => {
  it("is offered under its repository's save system, naming the skill, the repository and the branch, when attached with manage", async () => {
    const project = createProject({ name: "Arc work" });
    const { id } = await communityAccount();
    await connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id], access: "update" });
    const memories = await connectedSaveMemories("main", project.id);
    expect(memories).toHaveLength(1);
    const route = saveRoute(
      { agentId: "main" },
      { spaces: [], memories, systemOf: () => ({ id: "instance", name: "", outside: false, how: "" }) },
    );
    expect(route.systems).toEqual([expect.objectContaining({ id: "repository:example-org/arc@main", outside: true })]);
    const how = route.systems[0]?.how ?? "";
    expect(how).toContain("`repository-memory`");
    expect(how).toContain("example-org/arc");
    expect(how).toContain("`refs/heads/main`");
    expect(route.locations).toEqual([expect.objectContaining({ system: "repository:example-org/arc@main" })]);
  });

  // Frank, 24 Nov 2026: the save list shows the repository spaces, which are attached with use. A writer saves to one
  // in its own checkout of the repository, never through the link, so the link's access does not decide the offer.
  it("is offered where it is attached with use too, under the same save system", async () => {
    const project = createProject({ name: "Arc work" });
    const { id } = await communityAccount();
    await connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id], access: "use" });
    const memories = await connectedSaveMemories("main", project.id);
    expect(memories).toEqual([
      expect.objectContaining({ system: expect.objectContaining({ id: "repository:example-org/arc@main" }) }),
    ]);
  });

  it("is not offered in a project it is not attached to", async () => {
    const project = createProject({ name: "Arc work" });
    const other = createProject({ name: "Elsewhere" });
    const { id } = await communityAccount();
    await connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id], access: "use" });
    expect(await connectedSaveMemories("main", other.id)).toEqual([]);
  });
});

describe("disconnecting a repository space", () => {
  it("takes away its row and its index record here, and deletes nothing at Fold", async () => {
    const project = createProject({ name: "Arc work" });
    const { id } = await communityAccount();
    const memory = await connectMemory({ account: id, space: REPO_PROJECT, projects: [project.id] });
    await disconnectMemory(memory.id);
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(getSource(memory.sourceId)).toBeNull();
    expect(fold.deleted).toEqual([]);
  });
});
