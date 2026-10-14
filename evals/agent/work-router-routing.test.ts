/**
 * Agent test: recurring substantive work passes through work-router before
 * any scheduling route is chosen.
 *
 * Requires a live runtime and a real LLM call.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestContext, teardownTestContext, type TestContext } from "player-one-test";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";
import { loadedSkillIndex, waitForSkillLoad } from "./helpers/skill-routing.js";

let ctx: TestContext;
const createdSessionKeys: string[] = [];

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
    const projectId = process.env.PLAYER_ONE_TEST_PROJECT_ID?.trim();
    if (!projectId) {
      throw new Error("PLAYER_ONE_TEST_PROJECT_ID is required for live mai probes");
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

    const trace = await waitForSkillLoad(ctx.collector, "work-router");
    const workRouterIndex = loadedSkillIndex(trace, "work-router");
    const scheduleRouterIndex = loadedSkillIndex(trace, "schedule-router");

    expect(workRouterIndex).toBeGreaterThanOrEqual(0);
    if (scheduleRouterIndex >= 0) {
      expect(workRouterIndex).toBeLessThan(scheduleRouterIndex);
    }
  }, 60_000);
});
