/**
 * Agent test -- Projects skill and read-only project tools.
 *
 * Verifies that main can load the shipped Projects guidance and use the basic
 * project toolset in a real conversation without mutating project state.
 */

import { afterAll, beforeAll, describe, it } from "vitest";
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

async function waitForProjectToolCalls(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const calls = ctx.collector.getTrace()?.toolCalls ?? [];
    if (calls.includes("project_current") && calls.includes("project_list")) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const calls = ctx.collector.getTrace()?.toolCalls ?? [];
  throw new Error(`Project tool continuation did not complete. Tool calls: [${calls.join(", ")}]`);
}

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

describe("Projects agent behaviour", () => {
  it(
    "loads the Projects skill and inspects the current and available projects",
    async () => {
      const sessionKey = `e2e:projects:${Date.now()}`;
      createdSessionKey = `agent:main:${sessionKey}`;
      ctx.collector.collect(createdSessionKey);

      await ctx.client.sendMessage(
        sessionKey,
        testPrompt(
          "Load the 'projects' skill, then use the project tools to report the " +
          "current chat's project and list the available projects. Do not create, " +
          "edit, delete, or change any project or membership. Do not answer from " +
          "memory: call the tools now.",
        ),
      );

      await ctx.collector.waitForCompletion(180_000);
      await waitForProjectToolCalls();
      const trace = ctx.collector.getTrace();
      if (!trace) throw new Error("Projects trace was not collected");
      expectTraceCompleted(trace);
      expectToolCalled(trace, "skills_load");
      expectToolCalled(trace, "project_current");
      expectToolCalled(trace, "project_list");
    },
    300_000,
  );
});
