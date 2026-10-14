/** Agent test for session-scoped Speak back and live-voice precedence. */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectToolCalled,
  expectToolNotCalled,
  expectTraceCompleted,
  teardownTestContext,
  type TestContext,
  TraceCollector,
} from "player-one-test";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";
import { testPrompt } from "../../platform-tests/helpers/test-prompt.js";

let ctx: TestContext;
let createdSessionKey = "";
let activeVoiceSessionKey = "";

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  if (!ctx) return;
  try {
    if (activeVoiceSessionKey) {
      try {
        await ctx.client.request("voice.session.end", { sessionKey: activeVoiceSessionKey });
      } catch {}
    }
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
    }
    await permanentlyDeleteTestChats(ctx.client, [createdSessionKey]);
  } finally {
    await teardownTestContext(ctx);
  }
});

describe("Speak back conversation mode", () => {
  it("speaks back in webchat but yields to a live voice call", async () => {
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

    await ctx.client.request("voice.session.start", {
      agentId: "main",
      sessionKey: createdSessionKey,
      callId: `agent-test-${Date.now()}`,
      transport: "test",
    });
    activeVoiceSessionKey = createdSessionKey;

    // Ignore the background voice warm-up and collect only the caller's turn.
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    ctx.collector.stop();
    ctx.collector = new TraceCollector(ctx.client);
    ctx.collector.collect(createdSessionKey);

    await ctx.client.sendMessage(
      bareSessionKey,
      testPrompt("We are on the call now. In one short sentence, tell me what colour the sky is."),
    );

    const voiceTrace = await ctx.collector.waitForCompletion(180_000);
    expectTraceCompleted(voiceTrace);
    expectToolNotCalled(voiceTrace, "audio_say");
  }, 480_000);
});
