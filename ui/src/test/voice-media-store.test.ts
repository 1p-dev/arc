import { Blob as NativeBlob } from "node:buffer";
import { IDBFactory } from "fake-indexeddb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  VOICE_MEDIA_RETENTION_MS,
  VoiceMediaStorageError,
  createVoiceMediaStore,
} from "@/lib/voice-media-store";

const jsdomBlob = globalThis.Blob;

beforeAll(() => {
  Object.defineProperty(globalThis, "Blob", {
    configurable: true,
    writable: true,
    value: NativeBlob,
  });
});

afterAll(() => {
  Object.defineProperty(globalThis, "Blob", {
    configurable: true,
    writable: true,
    value: jsdomBlob,
  });
});

function createHarness(startAt = 1_000) {
  const indexedDB = new IDBFactory();
  let currentTime = startAt;
  const databaseName = `voice-media-${crypto.randomUUID()}`;
  const createStore = () => createVoiceMediaStore({
    indexedDB,
    databaseName,
    now: () => currentTime,
    randomId: () => "recording-1",
  });
  return {
    createStore,
    setTime: (value: number) => {
      currentTime = value;
    },
  };
}

async function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === "function") return await blob.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result ?? "")), { once: true });
    reader.addEventListener("error", () => reject(reader.error), { once: true });
    reader.readAsText(blob);
  });
}

describe("voice media store", () => {
  it("survives pause and reopen, then reconstructs chunks in sequence order", async () => {
    const harness = createHarness();
    const first = harness.createStore();
    const job = await first.createJob({
      ownerId: "agent:main",
      sessionKey: "agent:main:chat-1",
      mimeType: "audio/webm",
      fileName: "recording.webm",
    });

    await first.appendChunk(job.id, {
      sequence: 1,
      blob: new Blob([" world"], { type: "audio/webm" }),
    });
    await first.appendChunk(job.id, {
      sequence: 0,
      blob: new Blob(["hello"], { type: "audio/webm" }),
    });
    const paused = await first.pauseJob(job.id);
    expect(paused.status).toBe("paused");
    expect(paused.chunkCount).toBe(2);
    first.close();

    const reopened = harness.createStore();
    const saved = await reopened.getJob(job.id);
    expect(saved).toMatchObject({
      ownerId: "agent:main",
      sessionKey: "agent:main:chat-1",
      status: "paused",
      chunkCount: 2,
    });
    const reconstructed = await reopened.reconstructBlob(job.id);
    expect(reconstructed.type).toBe("audio/webm");
    expect(await readBlobText(reconstructed)).toBe("hello world");

    const recovered = await reopened.recoverByOwner("agent:main");
    expect(recovered).toHaveLength(1);
    expect(recovered[0].status).toBe("recovered");
    reopened.close();
  });

  it("atomically stores a final chunk before marking a recording ready", async () => {
    const harness = createHarness();
    const store = harness.createStore();
    const job = await store.createJob({
      ownerId: "agent:main",
      sessionKey: "agent:main:chat-2",
      mimeType: "audio/webm",
    });

    await store.appendChunk(job.id, {
      sequence: 0,
      blob: new Blob(["first"]),
    });
    const ready = await store.finaliseJob(job.id, {
      sequence: 1,
      blob: new Blob([" second"]),
    });

    expect(ready).toMatchObject({ status: "ready", chunkCount: 2, byteLength: 12 });
    expect(await readBlobText(await store.reconstructBlob(job.id))).toBe("first second");
    store.close();
  });

  it("fails closed on a duplicate chunk without changing durable audio", async () => {
    const harness = createHarness();
    const store = harness.createStore();
    const job = await store.createJob({
      ownerId: "agent:main",
      sessionKey: "agent:main:chat-3",
      mimeType: "audio/webm",
    });
    await store.appendChunk(job.id, { sequence: 0, blob: new Blob(["kept"]) });

    await expect(store.appendChunk(job.id, {
      sequence: 0,
      blob: new Blob(["replacement"]),
    })).rejects.toMatchObject({ code: "conflict" });

    expect(await readBlobText(await store.reconstructBlob(job.id))).toBe("kept");
    expect(await store.getJob(job.id)).toMatchObject({ chunkCount: 1, byteLength: 4 });
    store.close();
  });

  it("rejects a saved recording whose chunk sequence has a gap", async () => {
    const harness = createHarness();
    const store = harness.createStore();
    const job = await store.createJob({
      ownerId: "agent:main",
      sessionKey: "agent:main:chat-gap",
      mimeType: "audio/webm",
    });
    await store.finaliseJob(job.id, { sequence: 1, blob: new Blob(["incomplete"]) });

    await expect(store.reconstructBlob(job.id)).rejects.toMatchObject({ code: "corrupt" });
    store.close();
  });

  it("deletes job metadata and all stored chunks", async () => {
    const harness = createHarness();
    const store = harness.createStore();
    const job = await store.createJob({
      ownerId: "agent:main",
      sessionKey: "agent:main:chat-4",
      mimeType: "audio/webm",
    });
    await store.finaliseJob(job.id, { sequence: 0, blob: new Blob(["audio"]) });

    await store.deleteJob(job.id);

    expect(await store.getJob(job.id)).toBeNull();
    expect(await store.listByOwner("agent:main")).toEqual([]);
    await expect(store.reconstructBlob(job.id)).rejects.toBeInstanceOf(VoiceMediaStorageError);
    store.close();
  });

  it("prunes only jobs more than thirty days past their last update", async () => {
    const harness = createHarness(0);
    const store = harness.createStore();
    const oldJob = await store.createJob({
      id: "old",
      ownerId: "agent:main",
      sessionKey: "agent:main:old",
      mimeType: "audio/webm",
    });
    await store.appendChunk(oldJob.id, { sequence: 0, blob: new Blob(["old"]) });

    harness.setTime(VOICE_MEDIA_RETENTION_MS);
    expect(await store.pruneExpired()).toBe(0);
    const currentJob = await store.createJob({
      id: "current",
      ownerId: "agent:main",
      sessionKey: "agent:main:current",
      mimeType: "audio/webm",
    });

    harness.setTime(VOICE_MEDIA_RETENTION_MS + 1);
    expect(await store.pruneExpired()).toBe(1);
    expect(await store.getJob(oldJob.id)).toBeNull();
    expect(await store.getJob(currentJob.id)).not.toBeNull();
    store.close();
  });

  it("persists upload and workspace checkpoints across reopen", async () => {
    const harness = createHarness();
    const first = harness.createStore();
    const job = await first.createJob({
      ownerId: "agent:main",
      sessionKey: "agent:main:chat-5",
      mimeType: "audio/webm",
    });
    await first.finaliseJob(job.id, { sequence: 0, blob: new Blob(["voice"]) });
    await first.checkpointJob(job.id, { status: "queued" });
    await first.checkpointJob(job.id, {
      status: "uploading",
      uploadCheckpoint: {
        uploadId: "upload-1",
        workspaceId: "workspace-1",
        path: "attachments/recording.webm",
        receivedBytes: 3,
        totalBytes: 5,
      },
    });
    first.close();

    const reopened = harness.createStore();
    expect(await reopened.getJob(job.id)).toMatchObject({
      status: "uploading",
      uploadCheckpoint: {
        uploadId: "upload-1",
        receivedBytes: 3,
        totalBytes: 5,
      },
    });
    await reopened.checkpointJob(job.id, {
      status: "uploaded",
      workspaceRef: {
        workspaceId: "workspace-1",
        path: "attachments/recording.webm",
        fileName: "recording.webm",
        mimeType: "audio/webm",
        size: 5,
        origin: "voice-recorder",
      },
    });
    reopened.close();

    const verified = harness.createStore();
    expect(await verified.getJob(job.id)).toMatchObject({
      status: "uploaded",
      workspaceRef: {
        workspaceId: "workspace-1",
        path: "attachments/recording.webm",
        size: 5,
      },
    });
    verified.close();
  });

  // An older build kept its recordings in a database of its own name
  // (LEGACY_UI_VOICE_MEDIA_DATABASE_NAME, operator ruling 45). A recording
  // never sent is the person's own words: it moves on first open, chunks and
  // all, and the old database goes only once it has.
  it("moves the recordings an older build kept into its database on first open", async () => {
    const indexedDB = new IDBFactory();
    const old = createVoiceMediaStore({
      indexedDB,
      databaseName: "legacy-voice",
      legacyDatabaseName: null,
      randomId: () => "recording-old",
    });
    const job = await old.createJob({ ownerId: "agent:main", sessionKey: "agent:main:chat-9", mimeType: "audio/webm" });
    await old.appendChunk(job.id, { sequence: 0, blob: new Blob(["kept "], { type: "audio/webm" }) });
    await old.appendChunk(job.id, { sequence: 1, blob: new Blob(["words"], { type: "audio/webm" }) });
    await old.finaliseJob(job.id);
    old.close();

    const store = createVoiceMediaStore({ indexedDB, databaseName: "current-voice", legacyDatabaseName: "legacy-voice" });
    expect(await store.getJob(job.id)).toMatchObject({ id: job.id, status: "ready", chunkCount: 2 });
    expect(await readBlobText(await store.reconstructBlob(job.id))).toBe("kept words");
    expect((await store.listByOwner("agent:main")).map((entry) => entry.id)).toEqual([job.id]);
    store.close();

    const names = (await indexedDB.databases()).map((database) => database.name);
    expect(names).toContain("current-voice");
    expect(names).not.toContain("legacy-voice");
  });

  it("keeps its own copy of a job over the old one, and creates no old database when there is none", async () => {
    const indexedDB = new IDBFactory();
    const current = createVoiceMediaStore({ indexedDB, databaseName: "current-voice", legacyDatabaseName: null, randomId: () => "same" });
    const mine = await current.createJob({ ownerId: "agent:main", sessionKey: "agent:main:chat-1", mimeType: "audio/webm" });
    await current.appendChunk(mine.id, { sequence: 0, blob: new Blob(["newer"], { type: "audio/webm" }) });
    current.close();
    const old = createVoiceMediaStore({ indexedDB, databaseName: "legacy-voice", legacyDatabaseName: null, randomId: () => "same" });
    const theirs = await old.createJob({ ownerId: "agent:main", sessionKey: "agent:main:chat-1", mimeType: "audio/webm" });
    await old.appendChunk(theirs.id, { sequence: 0, blob: new Blob(["older"], { type: "audio/webm" }) });
    await old.appendChunk(theirs.id, { sequence: 1, blob: new Blob([" and more"], { type: "audio/webm" }) });
    old.close();

    const store = createVoiceMediaStore({ indexedDB, databaseName: "current-voice", legacyDatabaseName: "legacy-voice" });
    expect(await readBlobText(await store.reconstructBlob("same"))).toBe("newer");
    store.close();

    const fresh = new IDBFactory();
    const empty = createVoiceMediaStore({ indexedDB: fresh, databaseName: "current-voice", legacyDatabaseName: "never-there" });
    expect(await empty.listByOwner("agent:main")).toEqual([]);
    empty.close();
    expect((await fresh.databases()).map((database) => database.name)).toEqual(["current-voice"]);
  });

  it("rejects capture when durable browser storage is unavailable", async () => {
    const store = createVoiceMediaStore({ indexedDB: null });

    await expect(store.createJob({
      ownerId: "agent:main",
      sessionKey: "agent:main:chat-6",
      mimeType: "audio/webm",
    })).rejects.toMatchObject({
      code: "unavailable",
      message: "This browser cannot save voice recordings safely.",
    });
  });
});
