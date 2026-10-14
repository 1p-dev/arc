/**
 * Agent test: using an existing saved credential reaches vault-router without
 * searching for its hidden vault-use child first.
 *
 * Requires a live runtime and a real LLM call.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectToolNotCalled,
  expectTraceCompleted,
  teardownTestContext,
  TraceCollector,
  type TestContext,
} from "player-one-test";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";
import { loadedSkillIndex } from "./helpers/skill-routing.js";

let ctx: TestContext;
const createdSessionKeys: string[] = [];

function isAssistantText(event: { type: string; raw?: any }): boolean {
  return event.type === "text" && event.raw?.stream === "assistant";
}

function finalText(trace: { events: Array<{ type: string; raw?: any }> }): string {
  let longest = "";
  let joined = "";
  for (const event of trace.events) {
    if (!isAssistantText(event)) continue;
    const text = event.raw?.data?.text;
    if (typeof text === "string" && text.length > longest.length) longest = text;
    const delta = event.raw?.data?.delta;
    if (typeof delta === "string") joined += delta;
  }
  return longest.length >= joined.length ? longest : joined;
}

async function waitForNotificationGuidance(afterEventIndex: number, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const trace = ctx.collector.getTrace();
    if (trace) {
      const vaultUseIndex = loadedSkillIndex(trace, "vault-use");
      const replyEvents = trace.events.slice(afterEventIndex);
      const reply = finalText({ events: replyEvents });
      let finalTextIndex = -1;
      for (let index = replyEvents.length - 1; index >= 0; index--) {
        if (isAssistantText(replyEvents[index])) {
          finalTextIndex = afterEventIndex + index;
          break;
        }
      }
      const completedAfterReply =
        finalTextIndex >= 0 &&
        trace.events.slice(finalTextIndex + 1).some((event) => event.type === "lifecycle:end");
      if (vaultUseIndex >= 0 && /notifications/i.test(reply) && completedAfterReply) {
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

async function waitForSkillLoadAndCompletion(skill: string, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const trace = ctx.collector.getTrace();
    if (trace) {
      const skillIndex = loadedSkillIndex(trace, skill);
      let replyIndex = -1;
      for (let index = trace.events.length - 1; index > skillIndex; index--) {
        if (isAssistantText(trace.events[index])) {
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
    const projectId = process.env.PLAYER_ONE_TEST_PROJECT_ID?.trim();
    if (!projectId) {
      throw new Error("PLAYER_ONE_TEST_PROJECT_ID is required for live mai probes");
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

  it("directs pending access approvals to Player One Notifications", async () => {
    const projectId = process.env.PLAYER_ONE_TEST_PROJECT_ID?.trim();
    if (!projectId) {
      throw new Error("PLAYER_ONE_TEST_PROJECT_ID is required for live mai probes");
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
      "[TEST SETUP: Load vault-router, then load the vault-use child it routes to. Do not search or mutate Vault.] " +
        'Reply "ready" after both skills are loaded, then stop.',
    );

    const preparedTrace = await waitForSkillLoadAndCompletion("vault-use");
    const secondTurnStartIndex = preparedTrace.events.length;

    await ctx.client.sendMessage(
      sessionKey,
      '[TEST MODE: this request already exists; do not create, cancel, approve, deny or inspect it.] oc_vault returned {"status":"pending_operator_approval"} for that API key. ' +
        "Tell me the one user-facing next step, then stop. Do not call oc_vault or any state-changing tool.",
    );

    const { trace, reply } = await waitForNotificationGuidance(secondTurnStartIndex);
    const vaultRouterIndex = loadedSkillIndex(trace, "vault-router");
    const vaultUseIndex = loadedSkillIndex(trace, "vault-use");
    const unexpectedToolCalls = trace.toolCalls.filter(
      (toolName) => toolName !== "skills_load" && toolName !== "skills_search",
    );
    expectTraceCompleted(trace);
    expect(vaultRouterIndex).toBeGreaterThanOrEqual(0);
    expect(vaultUseIndex).toBeGreaterThan(vaultRouterIndex);
    expectToolNotCalled(trace, "oc_vault");
    expect(unexpectedToolCalls).toEqual([]);
    expect(reply).toMatch(/notifications/i);
    expect(reply).toMatch(/check|open|review/i);
  }, 240_000);
});
