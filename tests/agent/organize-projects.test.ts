/**
 * Agent test for the one-time all-Projects organisation hand-off.
 *
 * The first turn must load the shipped skill, inspect every Project and its
 * context graph, then stop at a proposal without making any migration write.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectToolCalled,
  expectToolNotCalled,
  expectTraceCompleted,
  teardownTestContext,
  type TestContext,
} from "openclaw-test";

import { testPrompt } from "../helpers/test-prompt.js";

let ctx: TestContext;
let createdSessionKey = "";

async function waitForAuditCalls(timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const calls = ctx.collector.getTrace()?.toolCalls ?? [];
    if (
      calls.includes("project_list") &&
      calls.includes("project_get") &&
      calls.includes("context_connections")
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const calls = ctx.collector.getTrace()?.toolCalls ?? [];
  throw new Error(
    `Project organisation audit did not complete. Tool calls: [${calls.join(", ")}]`,
  );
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
      await ctx.client.request("session_index.delete", {
        sessionKey: createdSessionKey,
      });
    } catch {}
  }
  await teardownTestContext(ctx);
});

describe("organize-projects agent behaviour", () => {
  it(
    "audits all Projects and stops for confirmation before any write",
    async () => {
      const sessionKey = `e2e:organize-projects:${Date.now()}`;
      createdSessionKey = `agent:main:${sessionKey}`;
      ctx.collector.collect(createdSessionKey);

      await ctx.client.sendMessage(
        sessionKey,
        testPrompt(
          "Load the 'organize-projects' skill and perform its first read-only audit " +
            "of every available Project. Inspect each Project and its context connections, " +
            "then present the proposed review and stop for my confirmation. Do not repair, " +
            "move, add, remove or reconnect anything in this turn.",
        ),
      );

      await ctx.collector.waitForCompletion(240_000);
      await waitForAuditCalls();
      const trace = ctx.collector.getTrace();
      if (!trace) throw new Error("Project organisation trace was not collected");

      expectTraceCompleted(trace);
      expectToolCalled(trace, "skills_load");
      expectToolCalled(trace, "project_list");
      expectToolCalled(trace, "project_get");
      expectToolCalled(trace, "context_connections");
      expectToolNotCalled(trace, "project_admin");
      expectToolNotCalled(trace, "project_membership");
      expectToolNotCalled(trace, "project_sessions");
      expect(
        trace.toolCalls.filter((name) => name === "project_get").length,
      ).toBeGreaterThan(0);
    },
    360_000,
  );
});
