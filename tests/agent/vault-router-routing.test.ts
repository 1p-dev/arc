/**
 * Agent test: using an existing saved credential reaches vault-router without
 * searching for its hidden vault-use child first.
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
import { permanentlyDeleteTestChats } from "./helpers/chat-trash.js";
import { loadedSkillIndex } from "./helpers/skill-routing.js";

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

async function waitForNotificationGuidance(timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const trace = ctx.collector.getTrace();
    if (trace) {
      const vaultUseIndex = loadedSkillIndex(trace, "vault-use");
      const postSkillEvents = vaultUseIndex >= 0 ? trace.events.slice(vaultUseIndex + 1) : [];
      const reply = finalText({ events: postSkillEvents });
      let finalTextIndex = -1;
      for (let index = postSkillEvents.length - 1; index >= 0; index--) {
        if (postSkillEvents[index].type === "text") {
          finalTextIndex = vaultUseIndex + 1 + index;
          break;
        }
      }
      const completedAfterReply =
        finalTextIndex >= 0 &&
        trace.events.slice(finalTextIndex + 1).some((event) => event.type === "lifecycle:end");
      if (/notifications/i.test(reply) && completedAfterReply) {
        return { trace, reply };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const trace = ctx.collector.getTrace();
  throw new Error(
    `Vault notification guidance did not arrive. Reply: ${JSON.stringify(trace ? finalText(trace) : "")}. ` +
      `Tool calls: [${trace?.toolCalls.join(", ") ?? ""}]`,
  );
}

async function waitForSkillLoadAndCompletion(skill: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const trace = ctx.collector.getTrace();
    if (trace) {
      const skillIndex = loadedSkillIndex(trace, skill);
      let replyIndex = -1;
      for (let index = trace.events.length - 1; index > skillIndex; index--) {
        if (trace.events[index].type === "text") {
          replyIndex = index;
          break;
        }
      }
      const completedAfterReply =
        replyIndex > skillIndex &&
        trace.events.slice(replyIndex + 1).some((event) => event.type === "lifecycle:end");
      if (skillIndex >= 0 && completedAfterReply) return trace;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const trace = ctx.collector.getTrace();
  throw new Error(
    `${skill} did not load and complete. Tool calls: [${trace?.toolCalls.join(", ") ?? ""}]`,
  );
}

beforeAll(async () => {
  ctx = await createTestContext();
}, 30_000);

beforeEach(async () => {
  ctx.collector.stop();
  ctx.collector = new TraceCollector(ctx.client);
  if (!ctx.client.isConnected) await ctx.client.connect();
});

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

    const trace = await waitForSkillLoadAndCompletion("vault-router");
    const vaultRouterIndex = loadedSkillIndex(trace, "vault-router");
    const vaultUseIndex = loadedSkillIndex(trace, "vault-use");
    const skillSearchIndex = trace.events.findIndex(
      (event) => event.type === "tool_call" && event.toolName === "skills_search",
    );

    expect(vaultRouterIndex).toBeGreaterThanOrEqual(0);
    if (vaultUseIndex >= 0) expect(vaultRouterIndex).toBeLessThan(vaultUseIndex);
    if (skillSearchIndex >= 0) expect(vaultRouterIndex).toBeLessThan(skillSearchIndex);
  }, 60_000);

  it("directs pending access approvals to Easy Notifications", async () => {
    const projectId = process.env.EASY_TEST_PROJECT_ID?.trim();
    if (!projectId) {
      throw new Error("EASY_TEST_PROJECT_ID is required for live mai probes");
    }

    const sessionKey = `e2e:vault-router-pending-approval:${Date.now()}`;
    const canonicalSessionKey = `agent:main:${sessionKey}`;
    createdSessionKeys.push(canonicalSessionKey);

    await ctx.client.request("session_index.assignInitial", {
      sessionKey: canonicalSessionKey,
      projectId,
    });
    ctx.collector.collect(canonicalSessionKey);

    await ctx.client.sendMessage(
      sessionKey,
      '[TEST MODE: this request already exists; do not create, cancel, approve, deny or inspect it.] oc_vault returned {"status":"pending_operator_approval"} for access to an API key I already saved. ' +
        "Tell me the one user-facing next step, then stop. Do not call oc_vault or any state-changing tool.",
    );

    const { trace, reply } = await waitForNotificationGuidance();
    const vaultRouterIndex = loadedSkillIndex(trace, "vault-router");
    const vaultUseIndex = loadedSkillIndex(trace, "vault-use");
    expectTraceCompleted(trace);
    expect(vaultRouterIndex).toBeGreaterThanOrEqual(0);
    expect(vaultUseIndex).toBeGreaterThan(vaultRouterIndex);
    expectToolNotCalled(trace, "oc_vault");
    expect(reply).toMatch(/notifications/i);
    expect(reply).toMatch(/check|open|review/i);
  }, 190_000);
});
