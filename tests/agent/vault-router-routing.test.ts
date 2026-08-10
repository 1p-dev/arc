/**
 * Agent test: using an existing saved credential reaches vault-router without
 * searching for its hidden vault-use child first.
 *
 * Requires a live gateway and a real LLM call.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestContext, teardownTestContext, type TestContext } from "openclaw-test";
import { permanentlyDeleteTestChats } from "./helpers/chat-trash.js";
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

describe("vault-router existing-credential gate", () => {
  it("loads vault-router before hidden-child discovery", async () => {
    const projectId = process.env.EASY_TEST_PROJECT_ID?.trim();
    if (!projectId) {
      throw new Error("EASY_TEST_PROJECT_ID is required for live mai probes");
    }

    const sessionKey = `e2e:vault-router-routing:${Date.now()}`;
    const canonicalSessionKey = `agent:main:${sessionKey}`;
    createdSessionKeys.push(canonicalSessionKey);

    await ctx.client.request("session_index.assignInitial", {
      sessionKey: canonicalSessionKey,
      projectId,
    });
    ctx.collector.collect(canonicalSessionKey);

    await ctx.client.sendMessage(
      sessionKey,
      "I need to use an API key I already saved for a local CLI command.\n\n" +
        "Do not run it yet. First tell me what you need to identify the saved credential.",
    );

    const trace = await waitForSkillLoad(ctx.collector, "vault-router");
    const vaultRouterIndex = loadedSkillIndex(trace, "vault-router");
    const vaultUseIndex = loadedSkillIndex(trace, "vault-use");
    const skillSearchIndex = trace.events.findIndex(
      (event) => event.type === "tool_call" && event.toolName === "skills_search",
    );

    expect(vaultRouterIndex).toBeGreaterThanOrEqual(0);
    if (vaultUseIndex >= 0) expect(vaultRouterIndex).toBeLessThan(vaultUseIndex);
    if (skillSearchIndex >= 0) expect(vaultRouterIndex).toBeLessThan(skillSearchIndex);
  }, 60_000);
});
