/**
 * Agent test: Google Workspace setup asks the tenant to choose services and
 * access before it starts the connection workflow.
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
  type Trace,
  type TestContext,
} from "player-one-test";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";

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

function setupResponse(trace: Trace): string {
  const questionText = trace.events
    .filter(
      (event) =>
        event.type === "tool_call" &&
        (event.toolName === "ui_show" || event.toolName === "operator_ask"),
    )
    .map((event) => JSON.stringify(event.toolArgs))
    .join("\n");
  return `${finalText(trace)}\n${questionText}`;
}

async function waitForSetupQuestions(timeoutMs = 180_000): Promise<Trace> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const trace = ctx.collector.getTrace();
    if (trace) {
      const response = setupResponse(trace);
      const hasServices = [
        "Calendar",
        "Gmail",
        "Drive",
        "Tasks",
        "Docs",
        "Sheets",
        "Slides",
      ].every((service) => new RegExp(service, "i").test(response));
      let questionIndex = -1;
      for (let index = trace.events.length - 1; index >= 0; index--) {
        const event = trace.events[index];
        if (
          event.type === "tool_call" &&
          (event.toolName === "ui_show" || event.toolName === "operator_ask")
        ) {
          questionIndex = index;
          break;
        }
      }
      const completedAfterQuestion =
        questionIndex < 0 ||
        trace.events.slice(questionIndex + 1).some((event) => event.type === "lifecycle:end");
      if (hasServices && completedAfterQuestion) return trace;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const trace = ctx.collector.getTrace();
  throw new Error(
    `Google Workspace setup questions did not arrive. Tool calls: [${trace?.toolCalls.join(", ") ?? ""}]`,
  );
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

    const testProjectId = process.env.PLAYER_ONE_TEST_PROJECT_ID?.trim();
    if (testProjectId) {
      await ctx.client.request("session_index.assignInitial", {
        sessionKey: canonicalSessionKey,
        projectId: testProjectId,
      });
    }

    await ctx.client.sendMessage(
      sessionKey,
      "[TEST MODE: this test's expected natural pause is the required setup question.] " +
        "I want to connect Google Workspace to this Player One instance. Start the default guided setup. " +
        "I have not decided which Google services or access level it should have. " +
        "Ask me the required choices together, then stop. Do not choose for me and do not start the connection.",
    );

    await ctx.collector.waitForCompletion(180_000);
    const trace = await waitForSetupQuestions();
    expectTraceCompleted(trace);
    expectToolNotCalled(trace, "connections");
    expectToolNotCalled(trace, "oc_vault");

    const reply = setupResponse(trace);
    for (const service of ["Calendar", "Gmail", "Drive", "Tasks", "Docs", "Sheets", "Slides"]) {
      expect(reply).toMatch(new RegExp(service, "i"));
    }
    expect(reply).toMatch(/administrator|admin/i);
    expect(reply).toMatch(/multiple|several|more than one/i);
    expect(reply).toMatch(/read[ -]?only/i);
    expect(reply).toMatch(/read\s*(?:and|\/)\s*write|read-write/i);
  }, 360_000);
});
