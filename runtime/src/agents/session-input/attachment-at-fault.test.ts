/**
 * The mark that tells a held message whose file is the problem from one held for another reason. Real store and
 * delivery service; only the transcription and the turn are doubled.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WorkspaceAttachmentPreparationError,
  type WorkspaceAttachmentPreparationErrorCode,
} from "../../media-understanding/workspace-attachment-error.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";

const CHAT = "agent:main:webchat:held-file";
const REFUSAL = "This chat can't start here. Open a new chat instead.";

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) {
    stop();
  }
});

/** Queue one voice note, run the queue, and return its row as the page is given it. */
async function heldNote(failures: { preparing?: Error; running?: Error }) {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  const service = createSessionInputDeliveryService({
    store,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    maxAttempts: 1,
    pollMs: 60_000,
    hasPersisted: () => false,
    trySteer: () => false,
    preprocessComposerAudio: async () => {
      if (failures.preparing) {
        throw failures.preparing;
      }
      return undefined;
    },
    runTurn: async () => {
      if (failures.running) {
        throw failures.running;
      }
    },
    appendFailureNotice: async () => {},
  });
  stops.push(() => {
    service.stop();
    db.close();
  });
  service.start();
  service.enqueueComposerMessage({
    delivery: {
      sessionKey: CHAT,
      idempotencyKey: "note",
      input: {
        kind: "user",
        text: "",
        attachments: [
          {
            workspaceId: "ws-1",
            path: "voice/clip.webm",
            fileName: "clip.webm",
            mimeType: "audio/webm",
            size: 1024,
            origin: "voice-recorder",
          },
        ],
      },
      steerMode: "defer",
    },
    steerMode: "defer",
  });
  await service.drainNow();
  await service.waitForIdle();
  const item = () => service.getComposerQueueSnapshot(CHAT).items[0];
  return { item, store };
}

const fileError = (code: WorkspaceAttachmentPreparationErrorCode) =>
  new WorkspaceAttachmentPreparationError(code, "Workspace attachment is not valid audio");

describe("a held message says whether its file is the problem", () => {
  it.each(["malformed_audio", "audio_too_long", "source_changed", "invalid_reference"] as const)(
    "marks a note whose file failed (%s)",
    async (code) => {
      const { item } = await heldNote({ preparing: fileError(code) });
      expect(item()).toMatchObject({
        state: "failed",
        deliveryIssue: "Workspace attachment is not valid audio",
        attachmentAtFault: true,
      });
    },
  );

  it.each([
    ["nothing can transcribe it", { preparing: new Error("No provider can transcribe voice recordings") }],
    ["its transcript could not be saved", { preparing: fileError("transcript_persist_failed") }],
    ["its chat could not start", { running: new Error(REFUSAL) }],
  ])("leaves the mark out when %s", async (_why, failures) => {
    const { item } = await heldNote(failures);
    expect(item()).toMatchObject({ state: "failed", deliveryIssue: expect.any(String) });
    expect(item()).not.toHaveProperty("attachmentAtFault");
  });

  it("drops the mark when the same message is then held for another reason", async () => {
    const { item, store } = await heldNote({ preparing: fileError("malformed_audio") });
    store.updateComposerItemFields({ deliveryId: item().deliveryId, sessionKey: CHAT, deliveryIssue: REFUSAL });
    expect(item()).toMatchObject({ deliveryIssue: REFUSAL });
    expect(item()).not.toHaveProperty("attachmentAtFault");
  });
});
