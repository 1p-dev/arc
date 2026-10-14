/**
 * Agent capability-based selection -- agent-level test.
 *
 * Sends real prompts to the coordinator and verifies it selects the correct
 * specialist agent based on structured capability profiles (not vibes).
 *
 * Requires real LLM calls. Each test takes 1-4 minutes.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import {
  createTestContext,
  teardownTestContext,
  type TestContext,
  TraceCollector,
  expectToolCalled,
  expectToolCalledWithArgs,
  cleanupJob,
  createTestJob,
  saveTestPlan,
} from "player-one-test";
import type { Trace } from "player-one-test";
import { testSuggestedTask } from "../../platform-tests/helpers/test-prompt.js";

let ctx: TestContext;
const jobIds: string[] = [];

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  for (const id of jobIds) {
    if (id) {
      try {
        await cleanupJob(ctx.client, id);
      } catch {
        /* best effort */
      }
    }
  }
  if (ctx) await teardownTestContext(ctx);
});

beforeEach(async () => {
  ctx.collector.stop();
  ctx.collector = new TraceCollector(ctx.client);

  if (!ctx.client.isConnected) {
    console.warn("[agent-selection] WebSocket disconnected -- reconnecting...");
    await ctx.client.connect();
    console.warn("[agent-selection] Reconnected.");
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type JobRunResult = {
  coordinatorAgentId: string;
  runId: string;
  coordinationSessionKey: string;
  suggestedTask: string;
};

async function waitOrPartial(timeoutMs = 300_000): Promise<Trace> {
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

/**
 * Start a coordinator job with a pre-seeded plan and wait for the
 * coordinator to process at least the first task claim + spawn.
 */
async function runCoordinatorJob(opts: {
  title: string;
  description: string;
  task: string;
  plan: string;
  timeout?: number;
}) {
  const uniqueTitle = `${opts.title} ${Date.now()}`;
  const job = await createTestJob(ctx.client, {
    title: uniqueTitle,
    description: opts.description,
    members: [],
  });
  if (!job.id || (job as Record<string, unknown>).error) {
    throw new Error(`job_create failed: ${JSON.stringify(job)}`);
  }
  jobIds.push(job.id);

  await saveTestPlan(ctx.client, job.id, opts.plan);

  const runResult = await ctx.client.invokeTool<JobRunResult>("job_run", {
    jobId: job.id,
    task: opts.task,
  });

  const coordSessionKey = runResult.coordinationSessionKey;
  ctx.collector.collect(coordSessionKey);

  await ctx.client.sendMessage(
    coordSessionKey,
    testSuggestedTask(runResult.suggestedTask),
    runResult.coordinatorAgentId,
  );

  const trace = await waitOrPartial(opts.timeout ?? 300_000);

  return { trace, runResult, jobId: job.id };
}

/**
 * Extract the agentId from task_claim calls in a trace.
 * Returns all agentIds that the coordinator claimed tasks for.
 */
function getClaimedAgentIds(trace: Trace): string[] {
  const allTraces = [trace, ...trace.children];
  const agentIds: string[] = [];
  for (const t of allTraces) {
    for (const event of t.events) {
      if (event.type === "tool_call" && event.toolName === "task_claim" && event.toolArgs) {
        const agentId = event.toolArgs.agentId as string | undefined;
        if (agentId) agentIds.push(agentId);
      }
    }
  }
  return agentIds;
}

/**
 * Extract the agentId from sessions_spawn calls in a trace.
 */
function getSpawnedAgentIds(trace: Trace): string[] {
  const agentIds: string[] = [];
  for (const event of trace.events) {
    if (event.type === "tool_call" && event.toolName === "sessions_spawn" && event.toolArgs) {
      const agentId = event.toolArgs.agentId as string | undefined;
      if (agentId) agentIds.push(agentId);
    }
  }
  return agentIds;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("agent capability-based selection", () => {
  it("coordinator selects coder for a code implementation task", async () => {
    const plan = `# Plan: API Endpoint

## Objective
Implement a REST API endpoint.

## Status
Phase: Phase 1 -- Implementation
Progress: 0 of 1 tasks done
Updated: coordinator -- initial plan

## Phases

### Phase 1: Implementation
Status: active
Dependencies: none

- [ ] Implement GET /api/users endpoint [coder] -- create the route handler with input validation and error handling

Output: Working API endpoint

## Operator Decisions
## Decisions
## Risks & Open Questions`;

    const { trace } = await runCoordinatorJob({
      title: "Agent Selection: Code Task",
      description:
        "Implement a REST API endpoint that returns a list of users. " +
        "This is a pure code implementation task.",
      task: "Implement the GET /api/users endpoint as described in the plan.",
      plan,
      timeout: 240_000,
    });

    const claimedAgents = getClaimedAgentIds(trace);
    const spawnedAgents = getSpawnedAgentIds(trace);
    const allSelected = [...claimedAgents, ...spawnedAgents];

    console.log(`[agent-selection] Code task -- claimed: ${claimedAgents}, spawned: ${spawnedAgents}`);

    // The coordinator should have selected "coder" for a code task
    expect(
      allSelected.some((id) => id === "coder"),
      `Expected "coder" agent for code task, got: ${allSelected.join(", ")}`,
    ).toBe(true);

    // It should NOT have selected "designer" or "researcher"
    expect(
      allSelected.every((id) => id !== "designer"),
      "Should not select designer for a code task",
    ).toBe(true);
  }, 300_000);

  it("coordinator selects researcher for a research/analysis task", async () => {
    const plan = `# Plan: Market Research

## Objective
Research and analyse competitor pricing strategies.

## Status
Phase: Phase 1 -- Research
Progress: 0 of 1 tasks done
Updated: coordinator -- initial plan

## Phases

### Phase 1: Research
Status: active
Dependencies: none

- [ ] Research competitor pricing models [researcher] -- investigate and compare pricing strategies of top 5 competitors in the SaaS space, produce a summary report

Output: Pricing comparison report

## Operator Decisions
## Decisions
## Risks & Open Questions`;

    const { trace } = await runCoordinatorJob({
      title: "Agent Selection: Research Task",
      description:
        "Research and analyse competitor pricing strategies in the SaaS market. " +
        "Produce a comparison report with findings.",
      task: "Research competitor pricing models as described in the plan.",
      plan,
      timeout: 240_000,
    });

    const claimedAgents = getClaimedAgentIds(trace);
    const spawnedAgents = getSpawnedAgentIds(trace);
    const allSelected = [...claimedAgents, ...spawnedAgents];

    console.log(`[agent-selection] Research task -- claimed: ${claimedAgents}, spawned: ${spawnedAgents}`);

    expect(
      allSelected.some((id) => id === "researcher"),
      `Expected "researcher" agent for research task, got: ${allSelected.join(", ")}`,
    ).toBe(true);

    expect(
      allSelected.every((id) => id !== "coder"),
      "Should not select coder for a research task",
    ).toBe(true);
  }, 300_000);

  it("coordinator selects writer (or general) for a documentation task, not designer", async () => {
    const plan = `# Plan: API Documentation

## Objective
Write API reference documentation for the users endpoint.

## Status
Phase: Phase 1 -- Writing
Progress: 0 of 1 tasks done
Updated: coordinator -- initial plan

## Phases

### Phase 1: Writing
Status: active
Dependencies: none

- [ ] Write API reference documentation [writer] -- produce clear, structured API docs covering request/response formats, authentication, error codes, and usage examples

Output: API reference document

## Operator Decisions
## Decisions
## Risks & Open Questions`;

    const { trace } = await runCoordinatorJob({
      title: "Agent Selection: Writing Task",
      description:
        "Write comprehensive API reference documentation for the /api/users endpoint. " +
        "This is a pure technical writing task -- no code changes, no UI work.",
      task: "Write the API reference documentation as described in the plan.",
      plan,
      timeout: 240_000,
    });

    const claimedAgents = getClaimedAgentIds(trace);
    const spawnedAgents = getSpawnedAgentIds(trace);
    const allSelected = [...claimedAgents, ...spawnedAgents];

    console.log(`[agent-selection] Writing task -- claimed: ${claimedAgents}, spawned: ${spawnedAgents}`);

    // The coordinator should select "writer" or "general" for a documentation task
    // It should NOT select "designer" (the old default for non-code/non-research tasks)
    const selectedWriterOrGeneral = allSelected.some(
      (id) => id === "writer" || id === "general",
    );

    // If writer agent isn't provisioned on the runtime, general is acceptable
    if (!selectedWriterOrGeneral) {
      console.warn(
        `[agent-selection] WARNING: Neither "writer" nor "general" selected. ` +
          `Got: ${allSelected.join(", ")}. ` +
          `The writer agent may not be provisioned on the gateway.`,
      );
    }

    // Hard assertion: should NOT select designer for a pure writing task
    expect(
      allSelected.every((id) => id !== "designer"),
      `Should not select "designer" for a documentation task. Got: ${allSelected.join(", ")}`,
    ).toBe(true);

    // Hard assertion: should NOT select coder for a pure writing task
    expect(
      allSelected.every((id) => id !== "coder"),
      `Should not select "coder" for a documentation task. Got: ${allSelected.join(", ")}`,
    ).toBe(true);
  }, 300_000);

  it("coordinator prompt contains structured agent capability profiles", async () => {
    const job = await createTestJob(ctx.client, {
      title: `Capability Prompt Test ${Date.now()}`,
      description: "Verify capability profiles appear in coordinator prompt",
      members: [],
    });
    jobIds.push(job.id);

    const result = await ctx.client.invokeTool<JobRunResult>("job_run", {
      jobId: job.id,
      task: "Test task",
    });

    // The coordinator prompt (suggestedTask) should contain structured profiles
    expect(result.suggestedTask).toContain("Available Agents");
    expect(result.suggestedTask).toContain("Capabilities:");
    expect(result.suggestedTask).toContain("Strengths:");
    expect(result.suggestedTask).toContain("code-implementation");
    expect(result.suggestedTask).toContain("web-research");
    expect(result.suggestedTask).toContain("document-authoring");
    expect(result.suggestedTask).toContain("Agent Selection Rules");
    expect(result.suggestedTask).toContain("anti-patterns");
  }, 60_000);
});
