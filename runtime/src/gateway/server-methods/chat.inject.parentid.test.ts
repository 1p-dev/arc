import fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  appendInjectedAssistantMessageToTranscript,
  appendInjectedUserMessageToTranscript,
} from "./chat-transcript-inject.js";
import { createTranscriptFixtureSync } from "./chat.test-helpers.js";

// Guardrail: Ensure runtime "injected" assistant transcript messages are appended via SessionManager,
// so they are attached to the current leaf with a `parentId` and do not sever compaction history.
describe("gateway chat.inject transcript writes", () => {
  it("stores client correlation as metadata while keeping user text clean", () => {
    const { dir, transcriptPath } = createTranscriptFixtureSync({
      prefix: "player-one-chat-inject-client-id-",
      sessionId: "sess-client-id",
    });

    try {
      const appended = appendInjectedUserMessageToTranscript({
        transcriptPath,
        message: "clean user text",
        idempotencyKey: "send-1",
        clientMessageId: "send-1",
      });
      expect(appended.ok).toBe(true);

      const lines = fs.readFileSync(transcriptPath, "utf-8").split(/\r?\n/).filter(Boolean);
      const last = JSON.parse(lines.at(-1) as string) as {
        message?: { content?: string; clientMessageId?: string };
      };
      expect(last.message).toMatchObject({
        content: "clean user text",
        clientMessageId: "send-1",
      });
      expect(last.message?.content).not.toContain("<!-- clientId:");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("appends a Pi session entry that includes parentId", async () => {
    const { dir, transcriptPath } = createTranscriptFixtureSync({
      prefix: "player-one-chat-inject-",
      sessionId: "sess-1",
    });

    try {
      const appended = appendInjectedAssistantMessageToTranscript({
        transcriptPath,
        message: "hello",
      });
      expect(appended.ok).toBe(true);
      expect(appended.messageId).toBeTruthy();

      const lines = fs.readFileSync(transcriptPath, "utf-8").split(/\r?\n/).filter(Boolean);
      expect(lines.length).toBeGreaterThanOrEqual(2);

      const last = JSON.parse(lines.at(-1) as string) as Record<string, unknown>;
      expect(last.type).toBe("message");

      // The regression we saw: raw jsonl appends omitted this field entirely.
      expect(Object.prototype.hasOwnProperty.call(last, "parentId")).toBe(true);
      expect(last).toHaveProperty("id");
      expect(last).toHaveProperty("message");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
