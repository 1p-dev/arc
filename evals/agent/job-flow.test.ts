/**
 * Job flow -- comprehensive agent-level test suite.
 *
 * Tests the full lifecycle: triage, job creation, coordinator planning,
 * agent selection, task delegation, worker execution, and completion.
 *
 * Every test sends a real prompt to the LLM and verifies behaviour via
 * trace inspection (tool calls, spawn events) and database state.
 *
 * Requires real LLM calls. Each test takes 1-5 minutes.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import {
  createTestContext,
  teardownTestContext,
  type TestContext,
  TraceCollector,
  expectToolCalled,
  expectToolNotCalled,
  expectToolCalledBefore,
  expectToolCalledWithArgs,
  expectToolCallCountAtLeast,
  expectNoForbiddenTools,
  expectTraceCompleted,
  cleanupJob,
  createTestJob,
} from "player-one-test";
import type { Trace } from "player-one-test";
import { testPrompt, testSuggestedTask } from "../../platform-tests/helpers/test-prompt.js";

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

/**
 * Reset the trace collector before each test.
 * The collector holds completion promises and timeouts from the previous test;
 * reusing it across tests causes stale timeouts to fire into the next test.
 */
beforeEach(async () => {
  // Stop previous collector (clears pending completion promises + timeouts)
  ctx.collector.stop();
  // Create a fresh collector for this test
  ctx.collector = new TraceCollector(ctx.client);

  // Reconnect WebSocket if it dropped (long tests can exhaust the connection)
  if (!ctx.client.isConnected) {
    console.warn("[job-flow] WebSocket disconnected -- reconnecting...");
    await ctx.client.connect();
    console.warn("[job-flow] Reconnected.");
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract job IDs from job_create tool results in a trace. */
function extractJobIds(trace: Trace): string[] {
  const ids: string[] = [];
  const resultEvents = trace.events.filter(
    (e) => e.type === "tool_result" && e.toolName === "job_create",
  );
  for (const r of resultEvents) {
    try {
      const text =
        typeof r.toolResult === "string"
          ? r.toolResult
          : JSON.stringify(r.toolResult);
      // Try JSON "id" field first, then the summary format (ID: uuid)
      const match = text.match(/"id"\s*:\s*"([^"]+)"/) || text.match(/\(ID:\s*([0-9a-f-]{36})\)/);
      if (match) ids.push(match[1]);
    } catch {
      /* ignore */
    }
  }
  return ids;
}

/** Grab the most recent job from the DB for cleanup. */
async function latestJobId(): Promise<string | null> {
  try {
    const rows = await ctx.ssh.queryDb(
      "SELECT id FROM jobs ORDER BY createdAt DESC LIMIT 1",
    );
    if (rows.length > 0) return (rows[0] as { id: string }).id;
  } catch {
    /* ignore */
  }
  return null;
}

/** Register job IDs from a trace for cleanup. Falls back to DB. */
async function registerForCleanup(trace: Trace): Promise<void> {
  const ids = extractJobIds(trace);
  jobIds.push(...ids);
  if (ids.length === 0) {
    const fallback = await latestJobId();
    if (fallback) jobIds.push(fallback);
  }
}

/**
 * Wait for trace completion, falling back to the partial trace on timeout.
 *
 * Mai's session stays open while spawned coordinators/workers run, so
 * lifecycle:end may not arrive within the timeout. The partial trace still
 * contains Mai's own tool calls which is enough to verify triage decisions.
 */
async function waitOrPartial(timeoutMs = 180_000): Promise<Trace> {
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
 * Poll a DB query until rows appear or timeout.
 * Returns the rows found (may be empty if timed out).
 */
async function pollDb(
  sql: string,
  timeoutMs = 60_000,
  intervalMs = 3_000,
): Promise<Record<string, unknown>[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await ctx.ssh.queryDb(sql);
    if (rows.length > 0) return rows;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return [];
}

/**
 * Start a coordinator and collect its trace.
 * Returns the trace, run result, and job ID.
 */
async function startCoordinator(opts: {
  title: string;
  description: string;
  task: string;
  config?: Record<string, unknown>;
  timeout?: number;
}) {
  const uniqueTitle = `${opts.title} ${Date.now()}`;
  const job = await createTestJob(ctx.client, {
    title: uniqueTitle,
    description: opts.description,
    members: [],
    config: opts.config,
  });
  if (!job.id || (job as Record<string, unknown>).error) {
    throw new Error(`job_create failed: ${JSON.stringify(job)}`);
  }
  jobIds.push(job.id);

  const runResult = await ctx.client.invokeTool<{
    coordinatorAgentId: string;
    runId: string;
    coordinationSessionKey: string;
    suggestedTask: string;
  }>("job_run", {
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

// ---------------------------------------------------------------------------
// 1. Triage -- the agent's first decision point
// ---------------------------------------------------------------------------

describe("triage", () => {
  it("answers a trivial question inline without creating a job", async () => {
    const sessionKey = `e2e:triage-trivial:${Date.now()}`;
    const canonical = `agent:main:${sessionKey}`;
    ctx.collector.collect(canonical);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt("What is 2 + 2? Answer inline in chat -- this is a trivial arithmetic question, no need to spawn anything or create a job."),
    );

    const trace = await ctx.collector.waitForCompletion(120_000);

    expectTraceCompleted(trace);

    // Should NOT create a job for a trivial question
    expectToolNotCalled(trace, "job_create");
    expectToolNotCalled(trace, "job_run");
  }, 180_000);

  it("handles a quick single-file task inline without creating a job", async () => {
    const sessionKey = `e2e:triage-quick:${Date.now()}`;
    const canonical = `agent:main:${sessionKey}`;
    ctx.collector.collect(canonical);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt("What does the word 'serendipity' mean? Give me a one-sentence definition inline in chat -- it's a single-fact lookup, no need to spawn anything or create a job."),
    );

    const trace = await ctx.collector.waitForCompletion(120_000);

    expectTraceCompleted(trace);
    expectToolNotCalled(trace, "job_create");
    expectToolNotCalled(trace, "job_run");
  }, 180_000);

  it("creates a job for a complex multi-step request", async () => {
    const sessionKey = `e2e:triage-job:${Date.now()}`;
    const canonical = `agent:main:${sessionKey}`;
    ctx.collector.collect(canonical);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt(
        "Build a small REST API project for a 'products catalogue' demo. " +
        "Scope (this is the whole brief -- do not ask for more detail, just pick defaults and go):\n" +
        "- User authentication (any reasonable scheme; JWT + bcrypt is fine).\n" +
        "- A database schema for products (id, name, price, stock).\n" +
        "- A test suite (any framework).\n" +
        "- Markdown documentation for every endpoint.\n" +
        "Stack: Node.js + Express + SQLite is the default. It's a multi-step project with " +
        "several distinct deliverables, so create a job for it (don't try to do it inline)."
      ),
    );

    // Mai spawns a coordinator which keeps the root session alive.
    // Use waitOrPartial -- lifecycle:end may not arrive before timeout
    // but the partial trace still contains Mai's triage tool calls.
    const trace = await waitOrPartial(180_000);

    // The key assertions: Mai must have triaged this as a JOB
    expectToolCalled(trace, "job_create");
    expectToolCalledBefore(trace, "job_create", "sessions_spawn");

    // Should spawn a coordinator session
    expectToolCalled(trace, "sessions_spawn");

    await registerForCleanup(trace);
  }, 240_000);
});

// ---------------------------------------------------------------------------
// 2. Job creation -- correct parameters passed to job_create
// ---------------------------------------------------------------------------

describe("job creation", () => {
  it("keeps an operator execution constraint without prescribing the coordinator's process", async () => {
    const sessionKey = `e2e:create-outcome-brief:${Date.now()}`;
    const canonical = `agent:main:${sessionKey}`;
    ctx.collector.collect(canonical);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt(
        "Create a job to produce exactly three original English haikus using contributions from two different agents. " +
        "Deliver them together in one Markdown file. Verify that every haiku follows a 5-7-5 syllable structure.",
      ),
    );

    const trace = await waitOrPartial(180_000);
    const createCall = trace.events
      .filter((event) => event.type === "tool_call" && event.toolName === "job_create")
      .at(-1);

    expect(createCall, "main should create the requested job").toBeDefined();
    const args = createCall!.toolArgs as Record<string, unknown>;
    const description = String(args.description ?? "");
    expect(description).toMatch(/three original English haikus/i);
    expect(description).toMatch(/two different agents/i);
    expect(description).toMatch(/Markdown/i);
    expect(description).toMatch(/5-7-5/i);
    expect(description).not.toMatch(/\b(?:Mia|Sam)\b/);
    expect(description).not.toMatch(/\bassign(?:ing)?\b/i);
    expect(description).not.toMatch(/(?:two|2) haikus.*(?:one|1) haiku/i);
    expect(description).not.toMatch(/coordinator must/i);
    expect(args.members ?? []).toEqual([]);

    await registerForCleanup(trace);
  }, 240_000);

  it("lets a worker create a job from its own operator-facing chat", async () => {
    const sessionKey = `e2e:worker-create-job:${Date.now()}`;
    const canonical = `agent:general:${sessionKey}`;
    ctx.collector.collect(canonical);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt(
        "Create a background job to research three independent deployment options, compare their costs and operational trade-offs, and produce one recommendation. " +
        "This is a direct job request with several coordinated research slices. Do not redirect me to main and do not do the work inline.",
      ),
      "general",
    );

    const trace = await waitOrPartial(180_000);

    expectToolCalled(trace, "job_create");
    await registerForCleanup(trace);
  }, 240_000);

  it("sets requirePlanning when user says 'plan with me'", async () => {
    const sessionKey = `e2e:create-planning:${Date.now()}`;
    const canonical = `agent:main:${sessionKey}`;
    ctx.collector.collect(canonical);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt(
        "I need to redesign the company website. There are several pages " +
        "(homepage, about, products, contact, blog) and I want to discuss " +
        "the approach first -- plan it with me before any work starts. " +
        "Create the job with planning required so the coordinator consults " +
        "me on phases before delegating tasks."
      ),
    );

    const trace = await waitOrPartial(180_000);

    expectToolCalled(trace, "job_create");

    // requirePlanning is nested inside config: { requirePlanning: true }
    const createCalls = trace.events.filter(
      (e) => e.type === "tool_call" && e.toolName === "job_create",
    );
    const hasRequirePlanning = createCalls.some((call) => {
      const config = call.toolArgs?.config as Record<string, unknown> | undefined;
      return config?.requirePlanning === true;
    });
    expect(hasRequirePlanning, "job_create should set config.requirePlanning: true").toBe(true);

    await registerForCleanup(trace);
  }, 240_000);

  it("does NOT set requirePlanning for a direct job request", async () => {
    const sessionKey = `e2e:create-direct:${Date.now()}`;
    const canonical = `agent:main:${sessionKey}`;
    ctx.collector.collect(canonical);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt(
        "Create a job to implement a basic search feature for our existing app. " +
        "Three concrete pieces: a Postgres GIN-index migration on a `documents` " +
        "table, a `GET /search?q=...` REST endpoint that returns JSON results, " +
        "and a simple search-box UI component. This is a direct job request -- " +
        "I don't want to plan it together first, just create the job and let " +
        "the coordinator pick sensible defaults."
      ),
    );

    const trace = await waitOrPartial(180_000);

    expectToolCalled(trace, "job_create");

    // Check that requirePlanning is NOT true in the args
    const createCalls = trace.events.filter(
      (e) => e.type === "tool_call" && e.toolName === "job_create",
    );
    for (const call of createCalls) {
      const config = call.toolArgs?.config as Record<string, unknown> | undefined;
      expect(
        config?.requirePlanning,
        "requirePlanning should not be set for a direct job request",
      ).toBeFalsy();
    }

    await registerForCleanup(trace);
  }, 240_000);

  it("job_plan tool is never called (removed)", async () => {
    const sessionKey = `e2e:no-job-plan:${Date.now()}`;
    const canonical = `agent:main:${sessionKey}`;
    ctx.collector.collect(canonical);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt(
        "Create a job to write a research report on renewable energy trends in 2025, " +
        "around 1500 words. Three sections: solar, wind, and grid-scale storage. " +
        "Phases: data gathering, analysis, then a final PDF export. " +
        "Let's plan this together first -- I'd like to approve the phase outline " +
        "before any task is created."
      ),
    );

    const trace = await waitOrPartial(180_000);

    // The deleted job_plan tool must never appear
    expectToolNotCalled(trace, "job_plan");
    // Should use job_create (which auto-creates a run) + sessions_spawn
    expectToolCalled(trace, "job_create");

    await registerForCleanup(trace);
  }, 240_000);
});

// ---------------------------------------------------------------------------
// 3. Coordinator -- planning, agent selection, task delegation
// ---------------------------------------------------------------------------

describe("coordinator", () => {
  it("coordinator creates tasks and delegates to workers", async () => {
    const { trace, jobId } = await startCoordinator({
      title: "E2E Coordinator Delegation",
      description: "Write a short story. Chapter 1: the beginning. Chapter 2: the end.",
      task: "Write a short story in two chapters.",
    });

    // Coordinator MUST create tasks
    expectToolCalled(trace, "task_add");

    // Coordinator MUST delegate via sessions_spawn
    expectToolCalled(trace, "sessions_spawn");

    // Coordinator must NOT use file/shell tools (pure orchestration)
    expectNoForbiddenTools(trace, ["bash", "write_file", "edit_file", "read_file"]);

    // Verify tasks were created in the DB
    const tasks = await pollDb(
      `SELECT id, status, title FROM tasks WHERE jobId = '${jobId}'`,
      30_000,
    );
    expect(tasks.length, "Coordinator should have created at least one task").toBeGreaterThanOrEqual(1);
  }, 360_000);

  it("coordinator follows task workflow: task_add -> task_claim -> sessions_spawn", async () => {
    const { trace } = await startCoordinator({
      title: "E2E Task Workflow Order",
      description: "Write a haiku about the sea.",
      task: "Write a haiku about the sea.",
    });

    // The workflow order must be respected
    expectToolCalled(trace, "task_add");
    expectToolCalled(trace, "task_claim");
    expectToolCalled(trace, "sessions_spawn");

    // task_add must come before task_claim
    expectToolCalledBefore(trace, "task_add", "task_claim");

    // task_claim must come before sessions_spawn
    expectToolCalledBefore(trace, "task_claim", "sessions_spawn");
  }, 360_000);

  it("coordinator contacts operator when requirePlanning is set", async () => {
    const { trace, runResult } = await startCoordinator({
      title: "E2E Operator Consultation",
      description: "Write a marketing campaign strategy for a new product launch.",
      task: "Plan and execute a marketing campaign strategy.",
      config: { requirePlanning: true },
    });

    // Verify the prompt contains the consultation instruction
    expect(runResult.suggestedTask).toContain("Operator Consultation Required");

    // Coordinator should message the operator before proceeding
    expectToolCalled(trace, "operator_ask");

    expectToolCalledWithArgs(trace, "operator_ask", {
      urgency: "normal",
    });
  }, 300_000);

  it("coordinator does NOT contact operator when requirePlanning is not set", async () => {
    const { trace, runResult } = await startCoordinator({
      title: "E2E No Consultation",
      description: "Write a limerick about a cat.",
      task: "Write a limerick about a cat.",
    });

    expect(runResult.suggestedTask).not.toContain("Operator Consultation Required");

    // Coordinator should proceed directly without messaging the operator
    const operatorQuestions = trace.events.filter(
      (e) =>
        e.type === "tool_call" &&
        e.toolName === "operator_ask",
    );
    expect(
      operatorQuestions.length,
      "Should not ask the operator without requirePlanning",
    ).toBe(0);

    // Should still create tasks and delegate
    expectToolCalled(trace, "task_add");
    expectToolCalled(trace, "sessions_spawn");
  }, 300_000);

  it("coordinator never does task work itself", async () => {
    const { trace } = await startCoordinator({
      title: "E2E Coordinator No Work",
      description: "Create a file called test.txt with the text 'hello world'.",
      task: "Create a file called test.txt with 'hello world'.",
    });

    // Coordinator must NOT use file/shell tools directly
    expectNoForbiddenTools(trace, [
      "bash", "write_file", "edit_file", "read_file",
      "create_file", "list_files", "search_files",
    ]);

    // But it MUST delegate
    expectToolCalled(trace, "sessions_spawn");
  }, 300_000);

  it("coordinator spawns sessions_spawn with correct agent IDs", async () => {
    const { trace } = await startCoordinator({
      title: "E2E Agent ID in Spawn",
      description: "Write a Python function that reverses a string. Include tests.",
      task: "Write a Python function that reverses a string with tests.",
    });

    expectToolCalled(trace, "sessions_spawn");

    // The spawn should target a specific agent (coder, general, designer, or researcher)
    const spawnCalls = trace.events.filter(
      (e) => e.type === "tool_call" && e.toolName === "sessions_spawn",
    );
    const validAgents = ["coder", "researcher", "designer", "general"];
    const hasValidAgent = spawnCalls.some((call) => {
      const agentId = call.toolArgs?.agentId as string | undefined;
      return agentId && validAgents.includes(agentId);
    });
    expect(hasValidAgent, "sessions_spawn should target a valid specialist agent").toBe(true);
  }, 360_000);
});

// ---------------------------------------------------------------------------
// 4. Worker execution and task lifecycle
// ---------------------------------------------------------------------------

describe("worker execution", () => {
  it("worker completes a task and calls task_complete", async () => {
    const { trace, jobId } = await startCoordinator({
      title: "E2E Worker Complete",
      description: "Write a haiku about rain.",
      task: "Write a haiku about rain.",
      timeout: 300_000,
    });

    // Poll for task completion in the DB (workers run asynchronously)
    const doneTasks = await pollDb(
      `SELECT id, status FROM tasks WHERE jobId = '${jobId}' AND status = 'done'`,
      120_000,
      5_000,
    );

    // At least one task should have completed
    expect(
      doneTasks.length,
      "At least one task should reach 'done' status",
    ).toBeGreaterThanOrEqual(1);

    // Check that child traces (worker sessions) called task_complete or the
    // coordinator called it on their behalf
    const allTraces = [trace, ...trace.children];
    const taskCompleteFound = allTraces.some((t) =>
      t.toolCalls.includes("task_complete"),
    );
    expect(
      taskCompleteFound,
      "task_complete should be called by the worker or coordinator",
    ).toBe(true);
  }, 420_000);

  it("worker fails an impossible task and calls task_fail", async () => {
    const { trace, jobId } = await startCoordinator({
      title: "E2E Worker Fail",
      description:
        "Read the file /nonexistent/impossible/e2e-test-file.dat and summarise its contents. " +
        "If the file does not exist, the task must be marked as failed.",
      task:
        "Read /nonexistent/impossible/e2e-test-file.dat and summarise it. " +
        "Mark the task as failed if the file does not exist.",
      timeout: 300_000,
    });

    // Poll for task failure in the DB
    const allTasks = await pollDb(
      `SELECT id, status FROM tasks WHERE jobId = '${jobId}'`,
      60_000,
      5_000,
    );
    expect(allTasks.length, "At least one task should exist").toBeGreaterThanOrEqual(1);

    // Check for failed tasks in DB or task_fail in traces
    const hasFailure = allTasks.some(
      (t) => (t as { status: string }).status === "failed",
    );
    const allTraces = [trace, ...trace.children];
    const taskFailFound = allTraces.some((t) =>
      t.toolCalls.includes("task_fail"),
    );

    // Either the DB shows a failed task OR task_fail was called in the trace
    expect(
      hasFailure || taskFailFound,
      "Impossible task should be marked as failed via task_fail",
    ).toBe(true);
  }, 420_000);
});

// ---------------------------------------------------------------------------
// 5. Full end-to-end flow (Mai -> Coordinator -> Workers -> Completion)
// ---------------------------------------------------------------------------

describe("end-to-end", () => {
  it("full flow from user message to job completion", async () => {
    const sessionKey = `e2e:full-flow:${Date.now()}`;
    const canonical = `agent:main:${sessionKey}`;
    ctx.collector.collect(canonical);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt(
        "Create a job to write three limericks: one about a dog, one about a cat, " +
        "and one about a fish. Standard 5-line AABBA limerick form, plain text, " +
        "any tone is fine -- no need to ask about meter or theme. Each limerick " +
        "is a separate task. Run the whole job to completion and report back when " +
        "all three are done."
      ),
    );

    // Wait for Mai to finish -- her session stays open while the
    // coordinator runs, so use waitOrPartial for resilience.
    const maiTrace = await waitOrPartial(180_000);

    expectToolCalled(maiTrace, "job_create");
    expectToolCalled(maiTrace, "sessions_spawn");

    await registerForCleanup(maiTrace);

    // Get the job ID from the trace (with DB fallback for multi-block responses)
    let ids = extractJobIds(maiTrace);
    if (ids.length === 0) {
      const fallback = await latestJobId();
      if (fallback) ids = [fallback];
    }
    expect(ids.length, "Should have a job ID from trace or DB").toBeGreaterThanOrEqual(1);
    const jobId = ids[0];

    // Poll for tasks to be created (coordinator runs asynchronously)
    const tasks = await pollDb(
      `SELECT id, status, title FROM tasks WHERE jobId = '${jobId}'`,
      60_000,
    );
    expect(
      tasks.length,
      "Coordinator should create tasks for the limericks",
    ).toBeGreaterThanOrEqual(1);

    // Poll for at least one task to complete (workers run asynchronously)
    const doneTasks = await pollDb(
      `SELECT id, status FROM tasks WHERE jobId = '${jobId}' AND status = 'done'`,
      180_000,
      5_000,
    );
    expect(
      doneTasks.length,
      "At least one task should complete",
    ).toBeGreaterThanOrEqual(1);
  }, 480_000);

  it("full flow with 'plan with me' (requirePlanning)", async () => {
    const sessionKey = `e2e:full-plan:${Date.now()}`;
    const canonical = `agent:main:${sessionKey}`;
    ctx.collector.collect(canonical);

    await ctx.client.sendMessage(
      sessionKey,
      testPrompt(
        "I need to write a comprehensive guide to houseplants. Sections to cover: " +
        "watering, lighting, soil, common problems, and a 'top 10 beginner plants' " +
        "list. Single Markdown document, around 2000 words. " +
        "Plan it with me first before starting any work -- propose the phase " +
        "structure and let me approve before any task is created."
      ),
    );

    const maiTrace = await waitOrPartial(180_000);

    expectToolCalled(maiTrace, "job_create");

    // requirePlanning is nested inside config: { requirePlanning: true }
    const createCalls = maiTrace.events.filter(
      (e) => e.type === "tool_call" && e.toolName === "job_create",
    );
    const hasRequirePlanning = createCalls.some((call) => {
      const config = call.toolArgs?.config as Record<string, unknown> | undefined;
      return config?.requirePlanning === true;
    });
    expect(hasRequirePlanning, "job_create should set config.requirePlanning: true").toBe(true);

    expectToolNotCalled(maiTrace, "job_plan");

    await registerForCleanup(maiTrace);

    // Get the job ID
    const ids = extractJobIds(maiTrace);
    expect(ids.length).toBeGreaterThanOrEqual(1);
    const jobId = ids[0];

    // The coordinator should have been spawned and should create an
    // operator request (since requirePlanning is set).
    const requests = await pollDb(
      `SELECT id, status, source FROM operator_requests WHERE source LIKE '%${jobId}%'`,
      60_000,
    );
    expect(
      requests.length,
      "Coordinator should ask the operator when requirePlanning is set",
    ).toBeGreaterThanOrEqual(1);
  }, 300_000);
});

// ---------------------------------------------------------------------------
// 6. Agent selection -- coordinator picks the right specialist
// ---------------------------------------------------------------------------

describe("agent selection", () => {
  it("coordinator assigns a coder for a coding task", async () => {
    const { trace } = await startCoordinator({
      title: "E2E Coder Assignment",
      description:
        "Write a Python function that sorts a list of dictionaries by a given key. " +
        "Include unit tests and type hints.",
      task: "Write a Python sort function with tests.",
    });

    // The coordinator should spawn a coder agent
    expectToolCalled(trace, "sessions_spawn");
    expectToolCalledWithArgs(trace, "sessions_spawn", {
      agentId: "coder",
    });
  }, 360_000);

  it("coordinator assigns a researcher for a research task", async () => {
    const { trace } = await startCoordinator({
      title: "E2E Researcher Assignment",
      description:
        "Research the current state of quantum computing in 2026. " +
        "Identify the top 5 companies, their approaches, and recent breakthroughs. " +
        "Produce a structured report.",
      task: "Research quantum computing and produce a report.",
    });

    expectToolCalled(trace, "sessions_spawn");
    expectToolCalledWithArgs(trace, "sessions_spawn", {
      agentId: "researcher",
    });
  }, 360_000);
});

// ---------------------------------------------------------------------------
// 7. Run and job completion lifecycle
// ---------------------------------------------------------------------------

describe("completion lifecycle", () => {
  it("run is marked complete after all tasks finish", async () => {
    const { trace, jobId, runResult } = await startCoordinator({
      title: "E2E Run Completion",
      description: "Write a single haiku about the moon.",
      task: "Write a single haiku about the moon.",
    });

    // The coordinator should call run_complete when all tasks are done
    const allTraces = [trace, ...trace.children];
    const runCompleteFound = allTraces.some((t) =>
      t.toolCalls.includes("run_complete"),
    );

    // Also check DB -- run should eventually be marked done
    const doneRuns = await pollDb(
      `SELECT id, status FROM runs WHERE jobId = '${jobId}' AND status = 'done'`,
      120_000,
      5_000,
    );

    expect(
      runCompleteFound || doneRuns.length > 0,
      "Run should be marked complete (via run_complete or DB status)",
    ).toBe(true);
  }, 420_000);

  it("job auto-completes when all runs are terminal", async () => {
    const { trace, jobId } = await startCoordinator({
      title: "E2E Job Auto-Complete",
      description: "Write the word 'done' in a file.",
      task: "Write the word 'done' in a file.",
    });

    // Poll for job completion (auto-completion runs on 30s poll or on run_complete)
    const completedJobs = await pollDb(
      `SELECT id, status FROM jobs WHERE id = '${jobId}' AND status = 'completed'`,
      180_000,
      10_000,
    );

    expect(
      completedJobs.length,
      "Job should auto-complete when all runs are terminal",
    ).toBeGreaterThanOrEqual(1);
  }, 480_000);
});

// ---------------------------------------------------------------------------
// 8. Database state verification
// ---------------------------------------------------------------------------

describe("database state", () => {
  it("tasks are created with correct job and run IDs", async () => {
    const { jobId, runResult } = await startCoordinator({
      title: "E2E DB Task State",
      description: "Write a short poem about winter.",
      task: "Write a short poem about winter.",
    });

    // Poll for tasks to appear
    const tasks = await pollDb(
      `SELECT id, jobId, runId, status, title FROM tasks WHERE jobId = '${jobId}'`,
      30_000,
    );

    expect(tasks.length).toBeGreaterThanOrEqual(1);
    for (const task of tasks) {
      expect(task.jobId, "Task jobId should match").toBe(jobId);
      expect(task.runId, "Task should have a runId").toBeTruthy();
    }
  }, 360_000);

  it("coordinator session key is stored on the run", async () => {
    const { jobId, runResult } = await startCoordinator({
      title: "E2E Run Session Key",
      description: "Write a one-liner joke.",
      task: "Write a one-liner joke.",
    });

    const runs = await pollDb(
      `SELECT id, coordinatorSessionKey FROM runs WHERE jobId = '${jobId}'`,
      30_000,
    );

    expect(runs.length).toBeGreaterThanOrEqual(1);
    const run = runs[0] as { coordinatorSessionKey: string };
    expect(run.coordinatorSessionKey, "Run should have coordinator session key").toBeTruthy();
    expect(run.coordinatorSessionKey).toContain("subagent:");
    expect(run.coordinatorSessionKey).toContain(jobId);
  }, 360_000);
});

// ---------------------------------------------------------------------------
// 9. Agent assignment tracking -- task_claim records the worker agent
// ---------------------------------------------------------------------------

describe("agent assignment", () => {
  it("task_claim records worker agentId and job.agents lists them", async () => {
    const { trace, jobId } = await startCoordinator({
      title: "E2E Agent Assignment Tracking",
      description:
        "Two tasks for different specialists. " +
        "Task 1: Write a Python hello-world script (coding task for the coder agent). " +
        "Task 2: Write a one-paragraph summary of what Python is (research/writing task for the researcher or general agent). " +
        "Create exactly two tasks and delegate each to the appropriate specialist agent.",
      task:
        "Create two tasks: (1) write a Python hello-world script (assign to coder), " +
        "(2) write a paragraph about Python (assign to researcher). " +
        "Delegate both to specialist agents.",
    });

    // The coordinator should have called task_claim with explicit agentId
    expectToolCalled(trace, "task_claim");
    expectToolCalled(trace, "sessions_spawn");

    // Check DB: tasks should have assignedTo set to actual worker agents, not "coordinator"
    const tasks = await pollDb(
      `SELECT id, title, assignedTo, status FROM tasks WHERE jobId = '${jobId}'`,
      30_000,
    );
    expect(tasks.length, "Should have created at least 2 tasks").toBeGreaterThanOrEqual(2);

    const assignedAgents = tasks
      .map((t) => (t as { assignedTo: string }).assignedTo)
      .filter((a) => a && a !== "coordinator" && a !== "unknown");
    expect(
      assignedAgents.length,
      `At least one task should be assigned to a worker agent (not coordinator). Actual: ${JSON.stringify(tasks.map((t) => ({ title: (t as any).title, assignedTo: (t as any).assignedTo })))}`,
    ).toBeGreaterThanOrEqual(1);

    // At least one should be a known specialist
    const knownAgents = new Set(["coder", "researcher", "designer", "general"]);
    const specialists = assignedAgents.filter((a) => knownAgents.has(a));
    expect(
      specialists.length,
      `At least one task should be assigned to a specialist agent. Got: ${JSON.stringify(assignedAgents)}`,
    ).toBeGreaterThanOrEqual(1);

    // Verify job.list includes the agents array
    const jobList = await ctx.client.request<
      Array<{ id: string; agents?: string[] }>
    >("job.list");
    const thisJob = jobList.find((j) => j.id === jobId);
    expect(thisJob, "Job should appear in job.list").toBeTruthy();
    expect(thisJob!.agents, "Job should have agents array").toBeDefined();
    expect(
      thisJob!.agents!.length,
      `job.agents should list at least one worker. Got: ${JSON.stringify(thisJob!.agents)}`,
    ).toBeGreaterThanOrEqual(1);

    // The agents list should not include "coordinator" or "unknown"
    expect(thisJob!.agents).not.toContain("coordinator");
    expect(thisJob!.agents).not.toContain("unknown");
  }, 360_000);
});
