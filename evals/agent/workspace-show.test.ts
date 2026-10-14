/**
 * Agent test -- workspace_show behaviour.
 *
 * Verifies that when asked to write files to a workspace, the LLM
 * calls workspace_show after writing so the operator can see the results.
 *
 * Requires real LLM calls. Each test takes 1-3 minutes.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import {
  createTestContext,
  teardownTestContext,
  type TestContext,
  TraceCollector,
  expectToolCalled,
  expectToolCalledBefore,
  expectTraceCompleted,
} from "player-one-test";
import type { Trace } from "player-one-test";
import { testPrompt } from "../../platform-tests/helpers/test-prompt.js";

let ctx: TestContext;
const workspaceIdsToClean: string[] = [];

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  // Clean up any workspaces created during tests
  for (const id of workspaceIdsToClean) {
    try {
      await ctx.client.invokeTool("workspace_delete", { workspaceId: id });
    } catch {
      /* best effort */
    }
  }
  if (ctx) await teardownTestContext(ctx);
});

beforeEach(async () => {
  ctx.collector.stop();
  ctx.collector = new TraceCollector(ctx.client);

  if (!ctx.client.isConnected) {
    console.warn("[workspace-show] WebSocket disconnected -- reconnecting...");
    await ctx.client.connect();
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Wait for trace completion, falling back to partial trace on timeout.
 * The agent may keep the session open longer than expected.
 */
async function waitOrPartial(timeoutMs = 120_000): Promise<Trace> {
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

/** Extract workspace IDs from tool results for cleanup. */
function extractWorkspaceIds(trace: Trace): string[] {
  const ids: string[] = [];
  for (const event of trace.events) {
    if (event.type !== "tool_result") continue;
    // Some tool_result events arrive without a toolResult payload (e.g. when
    // the agent's tool call errored before producing one); guard so a single
    // missing value doesn't poison the whole cleanup pass.
    const raw = event.toolResult;
    if (raw === undefined || raw === null) continue;
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    // Match workspace IDs from workspace_create or workspace_list results
    const matches = text.matchAll(/"id"\s*:\s*"([0-9a-f-]{36})"/g);
    for (const m of matches) ids.push(m[1]);
  }
  return [...new Set(ids)];
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("workspace-show agent behaviour", () => {
  it(
    "calls workspace_show after writing files when asked to create content in a workspace",
    async () => {
      const sessionKey = `e2e:ws-show:${Date.now()}`;
      const canonical = `agent:main:${sessionKey}`;
      ctx.collector.collect(canonical);

      // Ask the agent to write a file and show it. The prompt is designed
      // to trigger workspace_create (or reuse), workspace_write_file, and
      // workspace_show as instructed by the system prompt.
      await ctx.client.sendMessage(
        sessionKey,
        testPrompt(
          "Create a new workspace called 'smoke-test-show' (any sensible defaults " +
          "for the rest of the workspace_create args), write a single file " +
          "called 'hello.txt' with the literal text 'Hello world', and then show " +
          "the workspace to me with workspace_show. Do this directly -- do not " +
          "create a job and do not ask which workspace or filename to use, the " +
          "ones in this message are the answer."
        ),
      );

      const trace = await waitOrPartial(180_000);

      // Register workspace IDs for cleanup
      const wsIds = extractWorkspaceIds(trace);
      workspaceIdsToClean.push(...wsIds);

      // The agent should have called workspace_write_file
      expectToolCalled(trace, "workspace_write_file");

      // The agent should have called workspace_show
      expectToolCalled(trace, "workspace_show");

      // workspace_show should come after workspace_write_file
      expectToolCalledBefore(trace, "workspace_write_file", "workspace_show");
    },
    300_000,
  );

  it(
    "calls workspace_show with a path when writing to a subdirectory",
    async () => {
      const sessionKey = `e2e:ws-show-path:${Date.now()}`;
      const canonical = `agent:main:${sessionKey}`;
      ctx.collector.collect(canonical);

      await ctx.client.sendMessage(
        sessionKey,
        testPrompt(
          "Using any existing workspace (pick the first one workspace_list returns " +
          "-- I don't need to be consulted on which), write a file at " +
          "'reports/summary.md' with a brief two-line placeholder summary " +
          "(any reasonable wording), then show me the reports directory with " +
          "workspace_show. Do this directly, no job, no asking which workspace."
        ),
      );

      const trace = await waitOrPartial(180_000);

      const wsIds = extractWorkspaceIds(trace);
      workspaceIdsToClean.push(...wsIds);

      expectToolCalled(trace, "workspace_write_file");
      expectToolCalled(trace, "workspace_show");

      // Check that workspace_show was called with a path argument
      const showEvents = trace.events.filter(
        (e) => e.type === "tool_call" && e.toolName === "workspace_show",
      );
      expect(
        showEvents.length,
        "workspace_show should have been called at least once",
      ).toBeGreaterThanOrEqual(1);

      // At least one call should include a path
      const hasPath = showEvents.some((e) => {
        const args = e.toolArgs as Record<string, unknown> | undefined;
        return args?.path && typeof args.path === "string" && args.path.length > 0;
      });
      expect(hasPath, "workspace_show should include a path argument").toBe(true);
    },
    300_000,
  );
});
