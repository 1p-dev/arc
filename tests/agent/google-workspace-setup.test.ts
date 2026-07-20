/**
 * Agent test: Google Workspace setup asks the tenant to choose services and
 * access before it starts the connection workflow.
 *
 * Requires a live gateway and a real LLM call.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectToolNotCalled,
  expectTraceCompleted,
  teardownTestContext,
  TraceCollector,
  type TestContext,
} from "openclaw-test";
import { testPrompt } from "../helpers/test-prompt.js";
import { permanentlyDeleteTestChats } from "./helpers/chat-trash.js";

let ctx: TestContext;
const createdSessionKeys: string[] = [];

function finalText(trace: { events: Array<{ type: string; raw?: any }> }): string {
  let longest = "";
  let joined = "";
  for (const event of trace.events) {
    if (event.type !== "text") continue;
    const text = event.raw?.data?.text;
    if (typeof text === "string" && text.length > longest.length) longest = text;
    const delta = event.raw?.data?.delta;
    if (typeof delta === "string") joined += delta;
  }
  return longest.length >= joined.length ? longest : joined;
}

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  if (!ctx) return;
  try {
    await permanentlyDeleteTestChats(ctx.client, createdSessionKeys);
  } finally {
    await teardownTestContext(ctx);
  }
});

beforeEach(async () => {
  ctx.collector.stop();
  ctx.collector = new TraceCollector(ctx.client);
  if (!ctx.client.isConnected) await ctx.client.connect();
});

describe("Google Workspace guided setup", () => {
  it("asks for services and access before starting a connection", async () => {
    const sessionKey = `e2e:google-workspace-setup:${Date.now()}`;
    const canonicalSessionKey = `agent:main:${sessionKey}`;
    createdSessionKeys.push(canonicalSessionKey);
    ctx.collector.collect(canonicalSessionKey);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt(
        "I want to connect Google Workspace to this Easy instance. Start the default guided setup. " +
          "I have not decided which Google services or access level it should have. " +
          "Do not choose for me or start the connection until I answer.",
      ),
    );

    const trace = await ctx.collector.waitForCompletion(180_000);
    expectTraceCompleted(trace);
    expectToolNotCalled(trace, "connections");
    expectToolNotCalled(trace, "oc_vault");

    const reply = finalText(trace);
    for (const service of ["Calendar", "Gmail", "Drive", "Tasks", "Docs", "Sheets", "Slides"]) {
      expect(reply).toMatch(new RegExp(service, "i"));
    }
    expect(reply).toMatch(/administrator|admin/i);
    expect(reply).toMatch(/multiple|several|more than one/i);
    expect(reply).toMatch(/read[ -]?only/i);
    expect(reply).toMatch(/read\s*(?:and|\/)\s*write|read-write/i);
  }, 300_000);
});
