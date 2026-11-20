/**
 * A memory account's new key carried to the memories connected from it
 * (`rekey.ts`, review of 2026-11-20), through the real stores and a real vault
 * (`index-record.test-harness.ts`); only the Fold server is stood in for, and
 * the connect queue is counted. Each block is one rule: a memory the key does
 * not open stops none of the others and is reported with its step; adding the
 * account again with the same key finishes the job; a key change and a connect
 * again of one memory never write its record at once; and a key change with
 * no record of the memory's own makes none.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultRef } from "../../vault/types.js";
import type { MemoryProviderId } from "../types.js";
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
  /** The projects the server does not open with a key yet, as `<key> <project>`. */
  refused: new Set<string>(),
  /** Runs as a project is proved with a key, before the server answers. */
  onProbe: null as ((key: string) => void | Promise<void>) | null,
  searched: [] as Array<{ key: string; project: string }>,
}));

/** The real connect queue, counted: how many writes of a space asked for it, and how many it let start. */
const queue = vi.hoisted(() => ({ asked: 0, started: 0 }));

vi.mock("./connect-space.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./connect-space.js")>();
  return {
    ...real,
    oneConnectAtATime: <T>(provider: MemoryProviderId, spaceId: string, work: () => Promise<T>) => {
      queue.asked += 1;
      return real.oneConnectAtATime(provider, spaceId, () => {
        queue.started += 1;
        return work();
      });
    },
  };
});

vi.mock("../../knowledge/fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../knowledge/fold-client.js")>()),
  // A Fold Community server: it proves and searches a project with the key it is opened with.
  FoldClient: class {
    readonly key: string;
    constructor(_url: string, key: string) {
      this.key = key;
    }
    async getProject(ref: string) {
      await fold.onProbe?.(this.key);
      if (fold.refused.has(`${this.key} ${ref.toLowerCase()}`)) {
        throw new Error("Fold answered 401");
      }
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

const { getSource, listSources } = await import("../../context-sources/service.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { createProject } = await import("../../projects/store.js");
const { providerFor } = await import("../registry.js");
const { connectMemory } = await import("./memories.js");
const { addMemoryAccount } = await import("./service.js");

const SERVER = "https://fold.example.com";
const REPO_PROJECT = "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f";
const PLAIN_PROJECT = "0b9c6a51-1f0e-4f0a-9d7e-2c1f9e8b7a6d";

useRealStoresAndVault("rekey-");

beforeEach(() => {
  fold.refused = new Set();
  fold.onProbe = null;
  fold.searched = [];
});

function addAt(key: VaultRef) {
  return addMemoryAccount({ provider: "fold-community", url: SERVER, credentialRef: key });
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
  await opened.backend.search({ query: "launch", limit: 5 });
  return fold.searched[0]?.key;
}

function rowsOn(project: string) {
  return listSources().filter((source) => source.foldProjectId === project);
}

/** Turns of the event loop, enough for promise chains nothing holds back to run on. */
async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("a new key the server does not take for one memory", () => {
  it("moves the others, and reports the one left on the old key with its step", async () => {
    const work = createProject({ name: "Work" });
    const first = await capturedKey("first-key");
    const { account } = await addAt(first);
    const notes = await connectMemory({
      account: account.id,
      space: PLAIN_PROJECT,
      title: "Notes",
      projects: [work.id],
    });
    const arc = await connectMemory({ account: account.id, space: REPO_PROJECT, title: "Arc", projects: [work.id] });
    const second = await capturedKey("second-key");
    fold.refused.add(`second-key ${PLAIN_PROJECT}`);

    const added = await addAt(second);

    expect(added.leftOnOldKey).toEqual([
      {
        id: notes.id,
        title: "Notes",
        sourceId: notes.sourceId,
        code: "fold_project_unavailable",
        message: expect.stringContaining(`memory_accounts action=connect account=${account.id} space=${PLAIN_PROJECT}`),
      },
    ]);
    expect(getSource(arc.sourceId)?.config).toMatchObject({ credentialRef: second });
    expect(await searchedWith(arc.sourceId)).toBe("second-key");
    // The one left behind keeps its own grant on the old key, so it searches as before.
    expect(getSource(notes.sourceId)?.config).toMatchObject({ credentialRef: first });
    expect(await searchedWith(notes.sourceId)).toBe("first-key");
    expect(await usersOfKey(first)).toEqual([sourceUser(notes.sourceId)]);
    expect(await usersOfKey(second)).toEqual([accountUser(account.id), sourceUser(arc.sourceId)].toSorted());
  });

  it("is finished by adding the account again with the same key, once the server takes it", async () => {
    const work = createProject({ name: "Work" });
    const first = await capturedKey("first-key");
    const { account } = await addAt(first);
    const notes = await connectMemory({
      account: account.id,
      space: PLAIN_PROJECT,
      title: "Notes",
      projects: [work.id],
    });
    const second = await capturedKey("second-key");
    fold.refused.add(`second-key ${PLAIN_PROJECT}`);
    expect((await addAt(second)).leftOnOldKey).toEqual([expect.objectContaining({ id: notes.id })]);
    fold.refused.clear();

    const again = await addAt(second);

    expect(again.leftOnOldKey).toBeUndefined();
    expect(getSource(notes.sourceId)?.config).toMatchObject({ credentialRef: second });
    expect(await searchedWith(notes.sourceId)).toBe("second-key");
    expect(await usersOfKey(first)).toEqual([]);
    expect(await usersOfKey(second)).toEqual([accountUser(account.id), sourceUser(notes.sourceId)].toSorted());
  });
});

describe("a key change and a connect again of one memory at the same time", () => {
  it("never write its record at once, so the record is left on a key its own grant opens", async () => {
    const work = createProject({ name: "Work" });
    const first = await capturedKey("first-key");
    const { account } = await addAt(first);
    const notes = await connectMemory({
      account: account.id,
      space: PLAIN_PROJECT,
      title: "Notes",
      projects: [work.id],
    });
    const second = await capturedKey("second-key");
    let connectAgain: Promise<unknown> | undefined;
    let connectQueued = false;
    // While the key change proves the space with the new key, the memory is
    // connected again; then the server refuses the key change's probe.
    fold.onProbe = async (key) => {
      if (key !== "second-key") {
        return;
      }
      fold.onProbe = null;
      const asked = queue.asked;
      const started = queue.started;
      connectAgain = connectMemory({ account: account.id, space: PLAIN_PROJECT, title: "Notes", projects: [work.id] });
      for (let turn = 0; turn < 100 && queue.asked === asked; turn += 1) {
        await turns(1);
      }
      connectQueued = queue.asked > asked;
      // A queue nothing holds starts the connect at once: it then runs to its end before the probe is refused.
      await turns(2);
      if (queue.started > started) {
        await connectAgain;
      }
      throw new Error("Fold answered 503");
    };

    // The record is checked whatever the add answered; its answer comes last.
    const [added] = await Promise.allSettled([addAt(second)]);
    await connectAgain;

    expect(connectQueued).toBe(true);
    expect(await searchedWith(notes.sourceId)).toBe("second-key");
    expect(await usersOfKey(second)).toEqual([accountUser(account.id), sourceUser(notes.sourceId)].toSorted());
    expect(await usersOfKey(first)).toEqual([]);
    expect(added).toMatchObject({
      status: "fulfilled",
      value: { leftOnOldKey: [expect.objectContaining({ id: notes.id, code: "fold_project_unavailable" })] },
    });
  });
});

describe("a key change for a memory with no record of its own at its account's address", () => {
  it("makes no record, grants nothing, and reports the memory with its step", async () => {
    const work = createProject({ name: "Work" });
    const first = await capturedKey("first-key");
    const { account } = await addAt(first);
    const notes = await connectMemory({
      account: account.id,
      space: PLAIN_PROJECT,
      title: "Notes",
      projects: [work.id],
    });
    // Its record is kept at another address for the same server.
    getPlayerOneDb()
      .prepare("UPDATE fold_sources SET endpoint_url = ? WHERE id = ?")
      .run("https://fold-mirror.example.com", notes.sourceId);
    const second = await capturedKey("second-key");

    const added = await addAt(second);

    expect(rowsOn(PLAIN_PROJECT).map((source) => source.id)).toEqual([notes.sourceId]);
    expect(await usersOfKey(second)).toEqual([accountUser(account.id)]);
    expect(getSource(notes.sourceId)?.config).toMatchObject({ credentialRef: first });
    expect(await opensWith(notes.sourceId, first)).toBe("first-key");
    expect(added.leftOnOldKey).toEqual([
      expect.objectContaining({
        id: notes.id,
        sourceId: notes.sourceId,
        code: "memory_index_record_not_here",
        message: expect.stringContaining(`memory_accounts action=connect account=${account.id} space=${PLAIN_PROJECT}`),
      }),
    ]);
  });
});
