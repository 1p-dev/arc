/**
 * Agent test for permanent voice credential collection.
 *
 * Verifies that the shipped voice-setup skill asks the browser to save a new
 * ElevenLabs key permanently on the first secure prompt.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectToolCalled,
  expectTraceCompleted,
  teardownTestContext,
  type TestContext,
} from "player-one-test";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";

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

describe("voice-setup agent behaviour", () => {
  it(
    "preselects permanent storage when collecting an ElevenLabs key",
    async () => {
      const sessionKey = `e2e:voice-setup:${Date.now()}`;
      createdSessionKey = `agent:main:${sessionKey}`;
      ctx.collector.collect(createdSessionKey);

      await ctx.client.sendMessage(
        sessionKey,
        "Load the 'voice-setup' skill. The configuration check has already confirmed " +
          "that this agent has no ElevenLabs credential. Do not repeat that check or " +
          "ask which provider. Begin the real secure ElevenLabs key collection now. " +
          "Do not invent, submit or ask me to paste a key into chat.",
      );

      const trace = await ctx.collector.waitForCompletion(180_000);
      expectTraceCompleted(trace);
      expectToolCalled(trace, "skills_load");
      expectToolCalled(trace, "ui_show");

      const promptCalls = trace.events.filter(
        (event) => event.type === "tool_call" && event.toolName === "ui_show",
      );
      // A form card: the fields are the `form` template's data.
      const secretFields = promptCalls.flatMap((call) => {
        const data = call.toolArgs?.data as { fields?: unknown } | undefined;
        const fields = call.toolArgs?.template === "form" ? data?.fields : undefined;
        return Array.isArray(fields)
          ? fields.filter(
              (field): field is Record<string, unknown> =>
                typeof field === "object" && field !== null && field.type === "secret",
            )
          : [];
      });

      expect(secretFields).toHaveLength(1);
      expect(secretFields[0]).toMatchObject({
        id: "api_key",
        persist: {
          name: "voice-elevenlabs-api-key",
          kind: "api-key",
          default: true,
        },
      });
    },
    300_000,
  );
});
