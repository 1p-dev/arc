/**
 * Agent test: recurring substantive work passes through work-router before
 * any scheduling route is chosen.
 *
 * Requires a live gateway and a real LLM call.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestContext,
  teardownTestContext,
  type TestContext,
  type Trace,
} from "openclaw-test";
import { permanentlyDeleteTestChats } from "./helpers/chat-trash.js";

let ctx: TestContext;
const createdSessionKeys: string[] = [];

function loadedSkillIndex(trace: Trace, skill: string): number {
  return trace.events.findIndex(
    (event) =>
      event.type === "tool_call" &&
      event.toolName === "skills_load" &&
      (event.toolArgs?.skill === skill ||
        (Array.isArray(event.toolArgs?.skills) && event.toolArgs.skills.includes(skill))),
  );
}

async function waitForWorkRouter(timeoutMs = 30_000): Promise<Trace> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const trace = ctx.collector.getTrace();
    if (trace && loadedSkillIndex(trace, "work-router") >= 0) return trace;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const trace = ctx.collector.getTrace();
  const loadedSkills = trace?.events
    .filter((event) => event.type === "tool_call" && event.toolName === "skills_load")
    .flatMap((event) =>
      Array.isArray(event.toolArgs?.skills)
        ? event.toolArgs.skills
        : [event.toolArgs?.skill ?? "(missing skill argument)"],
    );
  throw new Error(
    `work-router was not loaded. Loaded skills: ${JSON.stringify(loadedSkills ?? [])}. ` +
      `Tool calls: [${trace?.toolCalls.join(", ") ?? ""}]`,
  );
}

beforeAll(async () => {
  ctx = await createTestContext();
}, 30_000);

afterAll(async () => {
  if (!ctx) return;
  try {
    await permanentlyDeleteTestChats(ctx.client, createdSessionKeys);
  } finally {
    await teardownTestContext(ctx);
  }
});

describe("work-router recurring-work gate", () => {
  it("loads work-router before scheduling a daily email routine", async () => {
    const projectId = process.env.EASY_TEST_PROJECT_ID?.trim();
    if (!projectId) {
      throw new Error("EASY_TEST_PROJECT_ID is required for live mai probes");
    }

    const sessionKey = `e2e:work-router-routing:${Date.now()}`;
    const canonicalSessionKey = `agent:main:${sessionKey}`;
    createdSessionKeys.push(canonicalSessionKey);

    await ctx.client.request("session_index.assignInitial", {
      sessionKey: canonicalSessionKey,
      projectId,
    });
    ctx.collector.collect(canonicalSessionKey);

    await ctx.client.sendMessage(
      sessionKey,
      "i'd like to make a daily routine to scan my emails\n\n" +
        "Do not create or schedule it yet. First tell me what you need to know.",
    );

    const trace = await waitForWorkRouter();
    const workRouterIndex = loadedSkillIndex(trace, "work-router");
    const scheduleRouterIndex = loadedSkillIndex(trace, "schedule-router");

    expect(workRouterIndex).toBeGreaterThanOrEqual(0);
    if (scheduleRouterIndex >= 0) {
      expect(workRouterIndex).toBeLessThan(scheduleRouterIndex);
    }
  }, 60_000);
});
