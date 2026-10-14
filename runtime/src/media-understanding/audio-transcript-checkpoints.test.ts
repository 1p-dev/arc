import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { SqliteAudioTranscriptCheckpointStore } from "./audio-transcript-checkpoints.js";

const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function createStore(): SqliteAudioTranscriptCheckpointStore {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  return new SqliteAudioTranscriptCheckpointStore(db);
}

describe("SqliteAudioTranscriptCheckpointStore", () => {
  it("uses the central 1p.db schema conflict key", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = new SqliteAudioTranscriptCheckpointStore(db);
    const key = {
      deliveryId: "delivery-schema",
      attachmentIndex: 0,
      sourceFingerprint: "source-schema",
      segmentIndex: 0,
    };

    store.saveCompletedSegment({
      ...key,
      startMs: 0,
      endMs: 600_000,
      transcript: "first result",
    });
    store.saveCompletedSegment({
      ...key,
      startMs: 0,
      endMs: 600_000,
      transcript: "updated result",
    });

    expect(store.getCompletedSegment(key)?.transcript).toBe("updated result");
  });

  it("reuses completed segments for the same delivery and source", () => {
    const store = createStore();
    const key = {
      deliveryId: "delivery-1",
      attachmentIndex: 2,
      sourceFingerprint: "source-a",
      segmentIndex: 1,
    };
    store.beginAttachment(key);
    store.saveCompletedSegment({
      ...key,
      startMs: 595_000,
      endMs: 1_195_000,
      transcript: "completed segment",
    });

    expect(store.getCompletedSegment(key)).toEqual({
      startMs: 595_000,
      endMs: 1_195_000,
      transcript: "completed segment",
    });
  });

  it("invalidates old segments when the source fingerprint changes", () => {
    const store = createStore();
    const oldKey = {
      deliveryId: "delivery-1",
      attachmentIndex: 0,
      sourceFingerprint: "source-a",
      segmentIndex: 0,
    };
    store.beginAttachment(oldKey);
    store.saveCompletedSegment({
      ...oldKey,
      startMs: 0,
      endMs: 600_000,
      transcript: "stale",
    });
    store.beginAttachment({
      deliveryId: oldKey.deliveryId,
      attachmentIndex: oldKey.attachmentIndex,
      sourceFingerprint: "source-b",
    });

    expect(store.getCompletedSegment(oldKey)).toBeUndefined();
  });

  it("removes every attachment checkpoint for a completed delivery", () => {
    const store = createStore();
    for (const attachmentIndex of [0, 1]) {
      const key = {
        deliveryId: "delivery-1",
        attachmentIndex,
        sourceFingerprint: "source-a",
        segmentIndex: 0,
      };
      store.beginAttachment(key);
      store.saveCompletedSegment({
        ...key,
        startMs: 0,
        endMs: 1_000,
        transcript: `attachment ${attachmentIndex}`,
      });
    }
    store.deleteDelivery("delivery-1");

    expect(
      store.getCompletedSegment({
        deliveryId: "delivery-1",
        attachmentIndex: 0,
        sourceFingerprint: "source-a",
        segmentIndex: 0,
      }),
    ).toBeUndefined();
  });
});
