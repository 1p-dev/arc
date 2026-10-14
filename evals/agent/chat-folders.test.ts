/**
 * Agent test for the shipped chat-folders skill and read-only folder tool path.
 *
 * Verifies that main can load the guidance and inspect the current Project's
 * folders in a real conversation without changing sidebar organisation.
 */

import { afterAll, beforeAll, describe, it } from "vitest";
import {
  createTestContext,
  expectToolCalled,
  expectTraceCompleted,
  teardownTestContext,
  type TestContext,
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

describe("Chat folders agent behaviour", () => {
  it(
    "loads the skill and lists folders in the current Project",
    async () => {
      const sessionKey = `e2e:chat-folders:${Date.now()}`;
      createdSessionKey = `agent:main:${sessionKey}`;
      ctx.collector.collect(createdSessionKey);

      await ctx.client.sendMessage(
        sessionKey,
        testPrompt(
          "Load the 'chat-folders' skill, then inspect the folders in this chat's " +
            "current Project. Report the folder names and direct chat counts. This is " +
            "read-only: do not create, rename, move, reorder, delete or assign anything. " +
            "Do not answer from memory; call the folder tool now.",
        ),
      );

      const trace = await ctx.collector.waitForCompletion(180_000);
      expectTraceCompleted(trace);
      expectToolCalled(trace, "skills_load");
      expectToolCalled(trace, "chat_folders");
    },
    300_000,
  );
});
