/**
 * A connected memory's index record, written by its memory provider on no
 * project (`index-record-write.ts`, Frank, 2026-11-20), through the real
 * stores and a real vault (`index-record.test-harness.ts`); only the Fold
 * server is stood in for. Each block is one rule: an account whose key a
 * project's chat captured connects, connects again and takes a new key; an
 * account given another key or removed while its space is proved links
 * nothing; a space is connected once, also when a row reaches it while the
 * connect proves it; a connect refused after the write takes away only what
 * it wrote and puts the memory's own record back as it was; and a change to a
 * connected memory tells the open pages.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultRef } from "../../vault/types.js";
import {
  accountUser,
  capturedKey,
  opensWith,
  sourceUser,
  usersOfKey,
  useRealStoresAndVault,
} from "./index-record.test-harness.js";

const fold = vi.hoisted(() => ({
  projects: [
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
    { id: "0b9c6a51-1f0e-4f0a-9d7e-2c1f9e8b7a6d", slug: "notes", name: "Notes", description: "", provider: "local" },
  ],
  /** Runs while a project is proved: after the connect's checks, before its record is written. */
  onProbe: null as (() => void | Promise<void>) | null,
  /** A key the server refuses once, as a new key it does not take yet. */
  refuseKeyOnce: null as string | null,
  searched: [] as Array<{ key: string; project: string }>,
}));

vi.mock("../../knowledge/fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../knowledge/fold-client.js")>()),
  // A Fold Community server: it proves and searches a project with the key it is opened with.
  FoldClient: class {
    readonly key: string;
    constructor(_url: string, key: string) {
      this.key = key;
    }
    async getProject(ref: string) {
      if (fold.refuseKeyOnce !== null && this.key === fold.refuseKeyOnce) {
        fold.refuseKeyOnce = null;
        throw new Error("Fold answered 401");
      }
      await fold.onProbe?.();
      const project = fold.projects.find((entry) => entry.id === ref.toLowerCase());
      if (!project) {
        throw new Error("Fold answered 404");
      }
      return project;
    }
    async listProjects() {
      return { projects: fold.projects, total: fold.projects.length };
    }
    async search(project: string) {
      fold.searched.push({ key: this.key, project });
      return {
        results: [{ content: "The launch is on Friday.", score: 0.9, metadata: { file_path: "notes/launch.md" } }],
      };
    }
  },
}));

const { createOrPromoteManualFoldSource, getFoldSource, listFoldSourceProjectLinks, upsertFoldSource } =
  await import("../../context-sources/store.js");
const { getSource, listSources } = await import("../../context-sources/service.js");
const { subscribeDomainEvents } = await import("../../infra/domain-events/bus.js");
const { memorySpaceProjects } = await import("../../memory-space-registry/attach.js");
const { listStoredMemorySpaces, readStoredMemorySpace } = await import("../../memory-space-registry/store.js");
const { createProject, deleteProject } = await import("../../projects/store.js");
const { providerFor } = await import("../registry.js");
const { connectMemory, disconnectMemory, updateMemoryConnection } = await import("./memories.js");
const { addMemoryAccount, removeMemoryAccount } = await import("./service.js");
const { readStoredMemoryAccount, saveStoredMemoryAccount } = await import("./store.js");

const SERVER = "https://fold.example.com";
/** The same Fold, at an address an older instance or another way in kept for it. */
const ELSEWHERE = "https://fold-mirror.example.com";
const REPO_PROJECT = "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f";
const PLAIN_PROJECT = "0b9c6a51-1f0e-4f0a-9d7e-2c1f9e8b7a6d";
const REPOSITORY = { owner: "example-org", repo: "arc", branch: "main" };

useRealStoresAndVault("index-record-write-");

beforeEach(() => {
  fold.onProbe = null;
  fold.refuseKeyOnce = null;
  fold.searched = [];
});

/** Adds a Fold Community account at the server with the key, as the Accounts page does. */
async function communityAccount(key: VaultRef) {
  const { account } = await addMemoryAccount({ provider: "fold-community", url: SERVER, credentialRef: key });
  return account;
}

/** The key search sends the server for the source: what its own grant opens, through its provider. */
async function searchedWith(sourceId: string): Promise<string | undefined> {
  const source = getSource(sourceId);
  if (!source) {
    throw new Error(`no source ${sourceId}`);
  }
  const opened = await providerFor(source).open(source);
  if (!("backend" in opened)) {
    throw new Error(opened.unavailable);
  }
  fold.searched = [];
  expect(await opened.backend.search({ query: "launch", limit: 5 })).toEqual([
    expect.objectContaining({ filePath: "notes/launch.md" }),
  ]);
  return fold.searched[0]?.key;
}

async function refusalOf(work: Promise<unknown>): Promise<{ code?: string; message?: string }> {
  try {
    await work;
  } catch (error) {
    return error as { code?: string; message?: string };
  }
  throw new Error("it was not refused");
}

/** Every Fold source row on a Fold project, at any address. */
function rowsOn(project: string) {
  return listSources().filter((source) => source.foldProjectId === project);
}

/** What a record is to search: its name, its config (its key among it) and whether it is a source somebody added. */
function recordAsSearchReadsIt(sourceId: string) {
  const record = getFoldSource(sourceId);
  return record && { name: record.name, config: record.config, isManual: record.isManual };
}

/** The account's row given another key, as a change on the Accounts page leaves it. */
async function giveAccountKey(accountId: string, key: VaultRef): Promise<void> {
  const row = readStoredMemoryAccount(accountId);
  if (!row) {
    throw new Error(`no account ${accountId}`);
  }
  await saveStoredMemoryAccount({
    id: row.id,
    provider: row.provider,
    name: row.name,
    url: row.url,
    credentialRef: key,
    place: row.place,
    confirmed: true,
  });
}

describe("an account whose key was captured in a project's chat", () => {
  it("connects a repository space with that key on no project, searched with the record's own grant", async () => {
    const chat = createProject({ name: "Launch chat" });
    const work = createProject({ name: "Arc work" });
    const key = await capturedKey("key-typed-in-the-chat", chat.id);
    const account = await communityAccount(key);

    const memory = await connectMemory({ account: account.id, space: REPO_PROJECT, projects: [work.id] });

    expect(memory).toMatchObject({
      kind: "repository",
      ref: `fold-community://fold.example.com/${REPO_PROJECT}`,
      repository: REPOSITORY,
      projectIds: [work.id],
    });
    // The record holds the account's own key, on no project, and is the key's one new user.
    expect(getSource(memory.sourceId)?.config).toMatchObject({ credentialRef: key });
    expect(listFoldSourceProjectLinks(memory.sourceId)).toEqual([]);
    expect(await usersOfKey(key)).toEqual([accountUser(account.id), sourceUser(memory.sourceId)].toSorted());
    expect(await searchedWith(memory.sourceId)).toBe("key-typed-in-the-chat");
    expect(fold.searched).toEqual([{ key: "key-typed-in-the-chat", project: REPO_PROJECT }]);
  });

  it("connects it again as the same memory and record, granting nothing twice", async () => {
    const chat = createProject({ name: "Launch chat" });
    const work = createProject({ name: "Arc work" });
    const key = await capturedKey("key-typed-in-the-chat", chat.id);
    const account = await communityAccount(key);
    const first = await connectMemory({ account: account.id, space: REPO_PROJECT, projects: [work.id] });
    const users = await usersOfKey(key);

    const again = await connectMemory({ account: account.id, space: REPO_PROJECT, projects: [work.id] });

    expect(again).toMatchObject({ id: first.id, sourceId: first.sourceId, kind: "repository" });
    expect(listStoredMemorySpaces()).toHaveLength(1);
    expect(await usersOfKey(key)).toEqual(users);
    expect(await searchedWith(again.sourceId)).toBe("key-typed-in-the-chat");
  });

  it("moves the record onto a new key captured in another chat, and lets go of the old one", async () => {
    const chat = createProject({ name: "Launch chat" });
    const later = createProject({ name: "Later chat" });
    const work = createProject({ name: "Arc work" });
    const first = await capturedKey("first-key", chat.id);
    const account = await communityAccount(first);
    const memory = await connectMemory({ account: account.id, space: REPO_PROJECT, projects: [work.id] });
    const second = await capturedKey("second-key", later.id);

    await addMemoryAccount({ provider: "fold-community", url: SERVER, credentialRef: second });

    expect(readStoredMemoryAccount(account.id)?.credentialRef).toEqual(second);
    expect(getSource(memory.sourceId)?.config).toMatchObject({ credentialRef: second });
    expect(await usersOfKey(first)).toEqual([]);
    expect(await usersOfKey(second)).toEqual([accountUser(account.id), sourceUser(memory.sourceId)].toSorted());
    expect(await searchedWith(memory.sourceId)).toBe("second-key");
  });
});

// The keys below belong to no project, so the route before this one reached
// the same steps and each rule is the only thing that differs.
describe("an account given another key or removed while its space is proved", () => {
  it("links nothing when the account's key changes, and takes back the grant it gave", async () => {
    const work = createProject({ name: "Notes work" });
    const key = await capturedKey("first-key");
    const other = await capturedKey("other-key");
    const account = await communityAccount(key);
    fold.onProbe = async () => {
      fold.onProbe = null;
      await giveAccountKey(account.id, other);
    };

    const refusal = await refusalOf(connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [work.id] }));

    expect(refusal.code).toBe("memory_account_changed");
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(rowsOn(PLAIN_PROJECT)).toEqual([]);
    expect(await usersOfKey(key)).toEqual([accountUser(account.id)]);
    expect(await usersOfKey(other)).toEqual([]);
  });

  it("links nothing when the account is removed, and leaves the key with no user", async () => {
    const work = createProject({ name: "Notes work" });
    const key = await capturedKey("first-key");
    const account = await communityAccount(key);
    fold.onProbe = async () => {
      fold.onProbe = null;
      await removeMemoryAccount(account.id);
    };

    const refusal = await refusalOf(connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [work.id] }));

    expect(refusal.code).toBe("memory_account_changed");
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(rowsOn(PLAIN_PROJECT)).toEqual([]);
    expect(await usersOfKey(key)).toEqual([]);
  });
});

describe("a space is connected once, also when a row reaches it while the connect proves it", () => {
  it("is refused by the instance's own catalogue row at the account's address, which stays as discovery wrote it", async () => {
    const work = createProject({ name: "Notes work" });
    const key = await capturedKey("the-key");
    const account = await communityAccount(key);
    fold.onProbe = () => {
      fold.onProbe = null;
      upsertFoldSource({
        id: "fold:notes",
        name: "notes",
        endpointUrl: SERVER,
        foldProjectId: PLAIN_PROJECT,
        config: { url: SERVER, projectId: PLAIN_PROJECT, slug: "notes" },
      });
    };

    const refusal = await refusalOf(connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [work.id] }));

    expect(refusal).toMatchObject({
      code: "memory_space_already_connected",
      message: expect.stringContaining("this instance's own Fold project"),
    });
    expect(rowsOn(PLAIN_PROJECT)).toEqual([expect.objectContaining({ id: "fold:notes", isManual: false })]);
    expect(getFoldSource("fold:notes")).toMatchObject({
      name: "notes",
      config: { url: SERVER, projectId: PLAIN_PROJECT, slug: "notes" },
    });
    expect(getFoldSource("fold:notes")?.config).not.toHaveProperty("credentialRef");
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(await usersOfKey(key)).toEqual([accountUser(account.id)]);
  });

  it("is refused by a plain source at another address, and the record it made goes with its grant", async () => {
    const work = createProject({ name: "Notes work" });
    const key = await capturedKey("the-key");
    const account = await communityAccount(key);
    let plain: { id: string } | undefined;
    fold.onProbe = () => {
      fold.onProbe = null;
      plain = createOrPromoteManualFoldSource({
        name: "Mirror notes",
        endpointUrl: ELSEWHERE,
        foldProjectId: PLAIN_PROJECT,
        config: { slug: "notes" },
      });
    };

    const refusal = await refusalOf(connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [work.id] }));

    expect(refusal).toMatchObject({
      code: "memory_space_already_connected",
      message: expect.stringContaining(`fold_sources action=delete id=${plain?.id}`),
    });
    expect(rowsOn(PLAIN_PROJECT).map((source) => source.id)).toEqual([plain?.id]);
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(await usersOfKey(key)).toEqual([accountUser(account.id)]);
  });

  it("refuses a connect again the same way, and keeps the memory and its record as they were", async () => {
    const work = createProject({ name: "Notes work" });
    const key = await capturedKey("the-key");
    const account = await communityAccount(key);
    const memory = await connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [work.id] });
    const record = recordAsSearchReadsIt(memory.sourceId);
    fold.onProbe = () => {
      fold.onProbe = null;
      createOrPromoteManualFoldSource({
        name: "Mirror notes",
        endpointUrl: ELSEWHERE,
        foldProjectId: PLAIN_PROJECT,
        config: { slug: "notes" },
      });
    };

    const refusal = await refusalOf(connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [work.id] }));

    expect(refusal.code).toBe("memory_space_already_connected");
    expect(recordAsSearchReadsIt(memory.sourceId)).toEqual(record);
    expect(readStoredMemorySpace(memory.id)).toMatchObject({ indexSource: memory.sourceId, account: account.id });
    expect(memorySpaceProjects(memory.id)).toEqual([{ projectId: work.id, linkPolicy: "use" }]);
    expect(await opensWith(memory.sourceId, key)).toBe("the-key");
  });
});

describe("a connect refused after its record was written", () => {
  it("takes away the record it made and the grant it gave", async () => {
    const work = createProject({ name: "Notes work" });
    const key = await capturedKey("the-key");
    const account = await communityAccount(key);
    fold.onProbe = () => {
      fold.onProbe = null;
      deleteProject(work.id);
    };

    const refusal = await refusalOf(connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [work.id] }));

    expect(refusal.code).toBe("project_not_found");
    expect(rowsOn(PLAIN_PROJECT)).toEqual([]);
    expect(listStoredMemorySpaces()).toEqual([]);
    expect(await usersOfKey(key)).toEqual([accountUser(account.id)]);
  });

  it("puts a memory's own record back as it was when a connect again is refused", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const key = await capturedKey("the-key");
    const account = await communityAccount(key);
    const memory = await connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [one.id] });
    const before = getFoldSource(memory.sourceId);
    const users = await usersOfKey(key);
    fold.onProbe = () => {
      fold.onProbe = null;
      deleteProject(two.id);
    };

    const refusal = await refusalOf(
      connectMemory({ account: account.id, space: PLAIN_PROJECT, title: "Renamed", projects: [one.id, two.id] }),
    );

    expect(refusal.code).toBe("project_not_found");
    expect(getFoldSource(memory.sourceId)).toEqual(before);
    expect(memorySpaceProjects(memory.id)).toEqual([{ projectId: one.id, linkPolicy: "use" }]);
    expect(await usersOfKey(key)).toEqual(users);
    expect(await searchedWith(memory.sourceId)).toBe("the-key");
  });

  it("leaves a record its account's new key never reached opening with the key it holds", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const first = await capturedKey("first-key");
    const account = await communityAccount(first);
    const memory = await connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [one.id] });
    const second = await capturedKey("second-key");
    // The server does not take the new key for the project yet: the account
    // takes it, and the record keeps the first.
    fold.refuseKeyOnce = "second-key";
    const rekey = await addMemoryAccount({ provider: "fold-community", url: SERVER, credentialRef: second });
    expect(rekey.leftOnOldKey).toEqual([expect.objectContaining({ id: memory.id, code: "fold_project_unavailable" })]);
    expect(readStoredMemoryAccount(account.id)?.credentialRef).toEqual(second);
    expect(getSource(memory.sourceId)?.config).toMatchObject({ credentialRef: first });

    // A connect again with the new key, refused after it rewrote the record.
    fold.onProbe = () => {
      fold.onProbe = null;
      deleteProject(two.id);
    };
    const refusal = await refusalOf(
      connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [one.id, two.id] }),
    );

    expect(refusal.code).toBe("project_not_found");
    expect(getSource(memory.sourceId)?.config).toMatchObject({ credentialRef: first });
    expect(await opensWith(memory.sourceId, first)).toBe("first-key");
    expect(await usersOfKey(second)).toEqual([accountUser(account.id)]);

    // The next connect again moves it onto the new key.
    const again = await connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [one.id] });
    expect(getSource(again.sourceId)?.config).toMatchObject({ credentialRef: second });
    expect(await usersOfKey(first)).toEqual([]);
    expect(await searchedWith(again.sourceId)).toBe("second-key");
  });
});

describe("a change to a connected memory tells the open pages", () => {
  it("sends context_connections.updated naming no project on a connect, an update, a new key and a disconnect", async () => {
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    const key = await capturedKey("the-key");
    const account = await communityAccount(key);
    const heard: unknown[] = [];
    const stop = subscribeDomainEvents((event) => {
      if (event.type === "context_connections.updated" && event.payload?.entityType === "memory") {
        heard.push([event.payload.action, event.payload.entityId, event.payload.projectIds]);
      }
    });
    let memoryId = "";
    try {
      const memory = await connectMemory({ account: account.id, space: PLAIN_PROJECT, projects: [one.id] });
      memoryId = memory.id;
      await updateMemoryConnection({ source: memory.id, projects: [one.id, two.id] });
      await addMemoryAccount({ provider: "fold-community", url: SERVER, credentialRef: await capturedKey("new-key") });
      await disconnectMemory(memory.id);
    } finally {
      stop();
    }

    expect(heard).toEqual([
      ["connect", memoryId, []],
      ["update", memoryId, []],
      ["rekey", memoryId, []],
      ["disconnect", memoryId, []],
    ]);
  });
});
