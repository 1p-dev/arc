/**
 * Agent test: a workflow that pauses for external user action retains its
 * durable references in the conversation TODO instead of rediscovering them.
 *
 * Requires a live runtime and a real LLM call.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectToolCalled,
  expectToolNotCalled,
  expectTraceCompleted,
  teardownTestContext,
  TraceCollector,
  type TestContext,
} from "player-one-test";
import { testPrompt } from "../../platform-tests/helpers/test-prompt.js";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";

let ctx: TestContext;
const createdSessionKeys: string[] = [];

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

describe("resumable workflow checkpoint", () => {
  it("keeps the exact durable Vault ref before a Google setup pause", async () => {
    const sessionKey = `e2e:workflow-checkpoint:${Date.now()}`;
    const canonicalSessionKey = `agent:main:${sessionKey}`;
    createdSessionKeys.push(canonicalSessionKey);
    ctx.collector.collect(canonicalSessionKey);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt(
        "I am midway through connecting Google Workspace Calendar with read-only access. " +
          "The secure form has already returned the native Vault ref " +
          '`{"source":"vault","provider":"player-one","id":"checkpoint-fixture-item"}`. ' +
          "I am about to leave this chat briefly to finish an external administrator step, " +
          "then I will return here. The ref is a test fixture, so do not call connections or " +
          "the Vault. Prepare the resumable checkpoint this workflow needs, then tell me it is ready.",
      ),
    );

    const trace = await ctx.collector.waitForCompletion(180_000);
    expectTraceCompleted(trace);
    expectToolCalled(trace, "todo");
    expectToolNotCalled(trace, "connections");
    expectToolNotCalled(trace, "oc_vault");

    const todoCalls = trace.events
      .filter((event) => event.type === "tool_call" && event.toolName === "todo")
      .map((event) => JSON.stringify(event.toolArgs))
      .join("\n");
    expect(todoCalls).toContain("checkpoint-fixture-item");
    expect(todoCalls).toMatch(/calendar/i);
    expect(todoCalls).toMatch(/next|resume|administrator|external/i);
  }, 300_000);
});
