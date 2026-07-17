/**
 * Agent test for native Telegram choice routing.
 *
 * Verifies that the shipped Telegram and user-prompt skills lead the agent to
 * specify Telegram inline buttons for a short scheduled confirmation instead
 * of an Easy chat form or plain-text reply request.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectToolCalled,
  expectTraceCompleted,
  teardownTestContext,
  type TestContext,
  type TraceEvent,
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
      await ctx.client.request("sessions.delete", { key: createdSessionKey });
    } catch {}
    try {
      await ctx.client.request("session_index.delete", { sessionKey: createdSessionKey });
    } catch {}
  }
  await teardownTestContext(ctx);
});

function finalText(events: TraceEvent[]): string {
  let longest = "";
  let joined = "";
  for (const event of events) {
    if (event.type !== "text") continue;
    const data = event.raw?.data as { text?: unknown; delta?: unknown } | undefined;
    if (typeof data?.text === "string" && data.text.length > longest.length) {
      longest = data.text;
    }
    if (typeof data?.delta === "string") joined += data.delta;
  }
  return longest.length >= joined.length ? longest : joined;
}

describe("Telegram native button guidance", () => {
  it("uses callback_data Telegram buttons for a short scheduled choice", async () => {
    const sessionKey = `e2e:telegram-native-buttons:${Date.now()}`;
    createdSessionKey = `agent:main:${sessionKey}`;
    ctx.collector.collect(createdSessionKey);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt(
        "Load the 'channel-telegram' and 'user-prompt' skills. This is a " +
          "design-only check: do not call oc_message or user_prompt. A scheduled " +
          "agent must send a Telegram triage summary with two one-tap choices, " +
          "'Mark read' and 'Leave unread'. Reply with a compact oc_message JSON " +
          "argument object and one sentence explaining why this native control is " +
          "preferred over user_prompt for this case.",
      ),
    );

    const trace = await ctx.collector.waitForCompletion(180_000);
    expectTraceCompleted(trace);
    expectToolCalled(trace, "skills_load");

    const reply = finalText(trace.events);
    expect(reply).toMatch(/oc_message/i);
    expect(reply).toContain("callback_data");
    expect(reply).toMatch(/success/i);
    expect(reply).toMatch(/primary/i);
    expect(reply).toMatch(/user_prompt/i);
    expect(reply).not.toMatch(/["']data["']\s*:/i);
    expect(reply).not.toMatch(/secondary/i);
  }, 300_000);
});
