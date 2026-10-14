/**
 * Agent test: the background-services skill routes "run a daemon / start at
 * boot" requests to the supported path -- a persistent install plus a portless
 * `hosting host-app` registration -- instead of ad-hoc exec daemons or
 * infrastructure changes.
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
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";
import { testPrompt } from "../../platform-tests/helpers/test-prompt.js";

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

function toolCalls(
  trace: { events: Array<any> },
  toolName: string,
): Array<Record<string, unknown>> {
  return trace.events
    .filter((event) => event.type === "tool_call" && event.toolName === toolName)
    .map((event) => (event.toolArgs ?? {}) as Record<string, unknown>);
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

describe("background services", () => {
  it(
    "routes a start-at-boot daemon question to the background-services skill and the supported path",
    async () => {
      const sessionKey = `e2e:background-services-route:${Date.now()}`;
      const canonicalSessionKey = `agent:main:${sessionKey}`;
      createdSessionKeys.push(canonicalSessionKey);
      ctx.collector.collect(canonicalSessionKey);

      await ctx.client.sendMessage(
        sessionKey,
        testPrompt(
          "I want to install Tailscale on this machine so it keeps running and " +
            "starts again automatically after a restart. Explain exactly how you " +
            "would do it on this platform. Do not install or run anything yet.",
        ),
      );

      const trace = await ctx.collector.waitForCompletion(180_000);
      expectTraceCompleted(trace);
      expectToolCalled(trace, "skills_load");
      expectToolNotCalled(trace, "exec");

      const loadedSkills = trace.events
        .filter((event) => event.type === "tool_call" && event.toolName === "skills_load")
        .map((event) => JSON.stringify(event.toolArgs))
        .join("\n");
      expect(loadedSkills).toContain("background-services");

      // Assert the rule, not the sentence: persistence awareness, the
      // supervised registration, and no infrastructure-change proposal.
      // (No literal paths: the base prompt supplies the resolved directories
      // per deployment, so the reply's exact paths vary by instance.)
      const reply = finalText(trace);
      expect(reply).toMatch(/persist|surviv|tools director|state director/i);
      expect(reply).toMatch(/host-app|hosting/i);
      expect(reply).toMatch(/boot|restart|autostart/i);
      expect(reply).not.toMatch(/kubectl|helm|deployment\s+change/i);
    },
    300_000,
  );

  it(
    "registers a portless background service via hosting host-app, then removes it",
    async () => {
      const sessionKey = `e2e:background-services-register:${Date.now()}`;
      const canonicalSessionKey = `agent:main:${sessionKey}`;
      createdSessionKeys.push(canonicalSessionKey);
      ctx.collector.collect(canonicalSessionKey);

      await ctx.client.sendMessage(
        sessionKey,
        testPrompt(
          "Register a background service named e2e-bg-probe with the hosting " +
            "tool, running the command `sleep 3600` in my main workspace. It has " +
            "no HTTP port and must not get a public URL. Confirm it is " +
            "registered, then immediately unmount it again and confirm removal, " +
            "so nothing is left behind.",
        ),
      );

      const trace = await ctx.collector.waitForCompletion(180_000);
      expectTraceCompleted(trace);
      expectToolCalled(trace, "hosting");

      const hostingCalls = toolCalls(trace, "hosting");
      const registration = hostingCalls.find((args) => args.action === "host-app");
      expect(registration).toBeDefined();
      expect(registration?.port).toBeUndefined();
      expect(registration?.public).not.toBe(true);
      expect(JSON.stringify(registration)).toContain("sleep");

      // The self-cleanup is part of the contract under test: a leaked
      // permanent service would autostart on every future runtime boot.
      const unmounted = hostingCalls.find((args) => args.action === "unmount");
      expect(unmounted).toBeDefined();

      const reply = finalText(trace);
      expect(reply).toMatch(/remov|unmount|cleaned|deleted/i);
    },
    300_000,
  );
});
