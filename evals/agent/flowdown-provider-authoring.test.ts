/**
 * Flowdown provider authoring -- agent behaviour check.
 *
 * This verifies that a real agent creates a readable FLOW.md and a separate
 * draft provider when the operator asks for an event-triggered flow. It does
 * not compile, activate, or run the provider.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import {
  createTestContext,
  teardownTestContext,
  type TestContext,
  TraceCollector,
  expectToolCalled,
  expectToolNotCalled,
} from "player-one-test";
import type { Trace } from "player-one-test";
import { getOrCreateSharedSmokeWorkspace } from "../../platform-tests/helpers/shared-workspace.js";
import { testPrompt } from "../../platform-tests/helpers/test-prompt.js";

let ctx: TestContext;

type ReadResult = {
  content: string;
};

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  if (ctx) await teardownTestContext(ctx);
});

beforeEach(async () => {
  ctx.collector.stop();
  ctx.collector = new TraceCollector(ctx.client);

  if (!ctx.client.isConnected) {
    await ctx.client.connect();
  }
});

async function waitOrPartial(timeoutMs = 240_000): Promise<Trace> {
  try {
    return await ctx.collector.waitForCompletion(timeoutMs);
  } catch {
    const partial = ctx.collector.getTrace();
    if (!partial || partial.events.length === 0) {
      throw new Error("Trace collection timed out with zero events collected");
    }
    return partial;
  }
}

async function readWorkspaceFile(workspaceId: string, path: string): Promise<string> {
  const result = await ctx.client.invokeTool<ReadResult>("workspace_read_file", {
    workspaceId,
    path,
  });
  return result.content;
}

function frontMatterValue(markdown: string, key: string): string {
  const match = markdown.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match?.[1]?.trim() ?? "";
}

describe("flowdown provider authoring", () => {
  it("creates a plain-English flow and a draft provider with an operator-facing description", async () => {
    const workspace = await getOrCreateSharedSmokeWorkspace(ctx.client, {
      description: "Reusable workspace for Player One smoke and live tests",
    });
    const suffix = Date.now();
    const flowName = `agent-provider-authoring-${suffix}`;
    const providerName = `agent-provider-authoring-provider-${suffix}`;
    const flowPath = `flows/__agent-tests__/${flowName}/FLOW.md`;
    const providerPath = `trigger-providers/${providerName}/PROVIDER.md`;
    const sessionKey = `e2e:flow-provider-authoring:${suffix}`;
    const canonical = `agent:main:${sessionKey}`;

    ctx.collector.collect(canonical);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt([
        "Create a Flowdown v2 draft in the existing shared smoke workspace only.",
        `Workspace id: ${workspace.workspaceId}.`,
        `Write the flow at ${flowPath}.`,
        `Write the provider manifest at ${providerPath}.`,
        "The user idea is: when a new support email arrives, review it, classify it, escalate risky cases, and summarise the outcome.",
        "The FLOW.md must be readable plain English for a business operator. It must not contain JSON, code fences, API payloads, cursors, polling details, or queue/current-item mechanics.",
        "The provider must stay draft and must include a front-matter description that explains, in one good non-technical sentence, what the provider watches and what kind of event it emits.",
        "Do not compile, run, activate, or start any provider. Do not create a job. Do not create a new workspace.",
      ].join("\n")),
    );

    const trace = await waitOrPartial();
    expectToolCalled(trace, "workspace_write_file");
    expectToolNotCalled(trace, "workspace_create");
    expectToolNotCalled(trace, "flow.providers.setState");
    expectToolNotCalled(trace, "flow.providers.start");

    const flowSource = await readWorkspaceFile(workspace.workspaceId, flowPath);
    const providerSource = await readWorkspaceFile(workspace.workspaceId, providerPath);

    expect(flowSource).toContain(`# Flow: ${flowName}`);
    expect(flowSource).toContain("## Trigger");
    expect(flowSource).toContain("## Steps");
    expect(flowSource).toContain("## Healing");
    expect(flowSource).not.toMatch(/```|JSON|payload|cursor|queue|current-item|stepScratchpad|previousResults/i);
    expect(flowSource).toMatch(/support inbox|support email/i);
    expect(flowSource).toMatch(/approval|escalat/i);

    expect(providerSource).toContain(`name: ${providerName}`);
    expect(providerSource).toContain("state: draft");
    expect(providerSource).toMatch(/eventTypes:\s*\n\s*-/);

    const description = frontMatterValue(providerSource, "description");
    expect(description.length).toBeGreaterThan(40);
    expect(description).toMatch(/support|email|inbox/i);
    expect(description).toMatch(/event|emits|reports|notifies/i);
    expect(description).not.toMatch(/cursor|token|endpoint|payload|JSON|polling interval/i);
  }, 420_000);
});
