/**
 * Agent test for the inline audio response contract.
 *
 * Verifies that the shipped audio-respond skill makes audio_say happen before
 * visible reply text, and that the successful player payload has no caption.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectToolCalled,
  expectTraceCompleted,
  teardownTestContext,
  type TestContext,
  type TraceEvent,
} from "player-one-test";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";
import { testPrompt } from "../../platform-tests/helpers/test-prompt.js";

let ctx: TestContext;
let createdSessionKey = "";

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  if (!ctx) return;
  try {
    await permanentlyDeleteTestChats(ctx.client, [createdSessionKey]);
  } finally {
    await teardownTestContext(ctx);
  }
});

function visibleText(event: TraceEvent): string {
  if (event.type !== "text") return "";
  const data = event.raw?.data as { text?: unknown; delta?: unknown } | undefined;
  if (typeof data?.text === "string") return data.text.trim();
  return typeof data?.delta === "string" ? data.delta.trim() : "";
}

describe("audio-respond agent behaviour", () => {
  it(
    "calls audio_say before visible text and returns a caption-free player payload",
    async () => {
      const sessionKey = `e2e:audio-respond:${Date.now()}`;
      createdSessionKey = `agent:main:${sessionKey}`;
      ctx.collector.collect(createdSessionKey);

      await ctx.client.sendMessage(
        sessionKey,
        testPrompt(
          "Load the 'audio-respond' skill, then send an inline audio reply saying " +
          "exactly: 'The audio player is ready before this transcript.' Add the " +
          "written note 'Nothing else to read.' as the skill describes.",
        ),
      );

      const trace = await ctx.collector.waitForCompletion(180_000);
      expectTraceCompleted(trace);
      expectToolCalled(trace, "skills_load");
      expectToolCalled(trace, "audio_say");

      const audioCallIndex = trace.events.findIndex(
        (event) => event.type === "tool_call" && event.toolName === "audio_say",
      );
      const firstVisibleTextIndex = trace.events.findIndex((event) => visibleText(event).length > 0);
      expect(audioCallIndex).toBeGreaterThanOrEqual(0);
      expect(firstVisibleTextIndex).toBeGreaterThan(audioCallIndex);
      // #78: the chat shows the spoken words in a voice quote; reply text is only what the agent adds.
      const written = trace.events.map(visibleText).join(" ");
      expect(written).not.toContain("The audio player is ready before this transcript");

      const audioResult = trace.events.find(
        (event) => event.type === "tool_result" && event.toolName === "audio_say",
      );
      expect(audioResult, "audio_say should return a successful player payload").toBeDefined();
      const resultText = typeof audioResult?.toolResult === "string"
        ? audioResult.toolResult
        : JSON.stringify(audioResult?.toolResult);
      expect(resultText).toContain("audioTag");
      expect(resultText).not.toContain("data-caption");
    },
    300_000,
  );
});
