/** Agent test for the session-scoped Speak back mode. */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectToolCalled,
  expectTraceCompleted,
  teardownTestContext,
  type TestContext,
} from "openclaw-test";
import { testPrompt } from "../helpers/test-prompt.js";

let ctx: TestContext;
let createdSessionKey = "";

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  if (!ctx) return;
  if (createdSessionKey) {
    try {
      await ctx.client.request("chat.mode", {
        action: "set",
        mode: "speak-back",
        sessionKey: createdSessionKey,
        agentId: "main",
        enabled: false,
        activationId: "agent-test",
      });
    } catch {}
    try {
      await ctx.client.request("sessions.delete", { key: createdSessionKey });
    } catch {}
    try {
      await ctx.client.request("session_index.delete", { sessionKey: createdSessionKey });
    } catch {}
  }
  await teardownTestContext(ctx);
});

describe("Speak back conversation mode", () => {
  it("force-loads audio_say on the first turn of a new session", async () => {
    const bareSessionKey = `e2e:speak-back:${Date.now()}`;
    createdSessionKey = `agent:main:${bareSessionKey}`;
    ctx.collector.collect(createdSessionKey);

    const mode = await ctx.client.request("chat.mode", {
      action: "set",
      mode: "speak-back",
      sessionKey: createdSessionKey,
      agentId: "main",
      enabled: true,
      activationId: "agent-test",
    });
    expect((mode as { enabled?: boolean }).enabled).toBe(true);

    await ctx.client.sendMessage(
      bareSessionKey,
      testPrompt("Reply with exactly this short sentence and no preamble: 'The timer is ready.'"),
    );

    const trace = await ctx.collector.waitForCompletion(180_000);
    expectTraceCompleted(trace);
    expectToolCalled(trace, "audio_say");
  }, 300_000);
});
