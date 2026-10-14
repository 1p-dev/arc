import { describe, expect, it } from "vitest";
import { APPENDED_WITHOUT_RUN_FIELD, isAppendedWithoutRunMessage } from "./appended-without-run.js";
import { buildAppendedTranscriptMessage } from "./chat-attachment-manifest.js";

describe("isAppendedWithoutRunMessage", () => {
  it("reads the mark off a persisted transcript row", () => {
    expect(isAppendedWithoutRunMessage({ role: "user", [APPENDED_WITHOUT_RUN_FIELD]: true })).toBe(true);
  });

  it("is false for an unmarked row and for anything that is not an object", () => {
    expect(isAppendedWithoutRunMessage({ role: "user", content: "do it" })).toBe(false);
    expect(isAppendedWithoutRunMessage({ role: "user", [APPENDED_WITHOUT_RUN_FIELD]: "true" })).toBe(false);
    expect(isAppendedWithoutRunMessage(undefined)).toBe(false);
    expect(isAppendedWithoutRunMessage(null)).toBe(false);
    expect(isAppendedWithoutRunMessage("playerOneAppendedWithoutRun")).toBe(false);
    expect(isAppendedWithoutRunMessage([{ [APPENDED_WITHOUT_RUN_FIELD]: true }])).toBe(false);
  });
});

describe("buildAppendedTranscriptMessage", () => {
  it("marks a user row so the interrupted-turn closer walks past it", () => {
    const message = buildAppendedTranscriptMessage({
      role: "user",
      message: "chunk-0000 text",
      timestamp: 1,
      idempotencyKey: "audio-chunk:chunk-0000-2026-09-15T09:46:37Z.webm",
    });

    expect(isAppendedWithoutRunMessage(message)).toBe(true);
    expect(message).toMatchObject({
      role: "user",
      content: "chunk-0000 text",
      timestamp: 1,
      idempotencyKey: "audio-chunk:chunk-0000-2026-09-15T09:46:37Z.webm",
    });
  });

  it("leaves an assistant row unmarked", () => {
    const message = buildAppendedTranscriptMessage({
      role: "assistant",
      message: "hi there",
      timestamp: 2,
    });

    expect(isAppendedWithoutRunMessage(message)).toBe(false);
    expect(Object.keys(message)).not.toContain(APPENDED_WITHOUT_RUN_FIELD);
    // pi's contract for an assistant row: content blocks, never a bare string
    // (a bare string could not compact; see canonicalizeAssistantContent).
    expect(message.content).toEqual([{ type: "text", text: "hi there" }]);
  });
});
