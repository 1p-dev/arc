/**
 * Agent test for getting a voice provider connected.
 *
 * Voice keeps no key of its own (one provider connection, phase 6): the
 * shipped voice-setup skill gets ElevenLabs connected once, on its provider
 * connection, by collecting the key in one secret field of a form card for the
 * `providers` tool. No voice key is asked for or stored.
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
    "collects an ElevenLabs key for the provider's connection, never a voice key",
    async () => {
      const sessionKey = `e2e:voice-setup:${Date.now()}`;
      createdSessionKey = `agent:main:${sessionKey}`;
      ctx.collector.collect(createdSessionKey);

      await ctx.client.sendMessage(
        sessionKey,
        "Load the 'voice-router' skill. The configuration check has already confirmed " +
          "that ElevenLabs is not connected. Do not repeat that check or ask which " +
          "provider. I want you to connect it for me rather than use the Accounts page: " +
          "begin the real secure ElevenLabs key collection now. " +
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
      // The key is the provider's, for every kind of model it offers: no voice key store entry.
      const persist = secretFields[0].persist as { name?: unknown } | undefined;
      expect(String(persist?.name ?? "")).not.toMatch(/^voice-/);
      const savedVoiceKey = trace.events.some(
        (event) =>
          event.type === "tool_call" &&
          event.toolName === "voice_setup" &&
          (event.toolArgs as { action?: unknown } | undefined)?.action === "save_credential",
      );
      expect(savedVoiceKey).toBe(false);
    },
    300_000,
  );
});
