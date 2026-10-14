/**
 * An ask ends only at a deadline it declared, through the dispatcher's real
 * 10 s sweep (#891).
 *
 * Agent and flow asks carry no idle timer (idle 0), and the sweep read that as
 * an idle deadline at the creation time: every such ask was reaped as "idle"
 * at the first tick after it was made, whatever its hard timeout said. On top
 * of that, an acceptance ask_flow gave its parent a fixed 5 s to suspend on the
 * ask before failing it. Both made a child-flow acceptance case pass or fail by
 * where the tick fell.
 *
 * Real: the pending_asks and flow_run_waits tables in a temp SQLite database,
 * the sweep on fake timers, the event bus and dispatch, and the ask verbs.
 * Mocked: the run store (the parent run), the resume (the proof the parent was
 * woken, and by what) and the agent call (an agent that has not answered yet).
 */
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (params: Record<string, unknown>) => Promise<unknown>;

const mocks = vi.hoisted(() => ({
  parent: {
    status: "running",
    env: {} as Record<string, string>,
  },
  methods: new Map<string, (params: Record<string, unknown>) => Promise<unknown>>(),
  resumeArtifactRun: vi.fn(async (_params: unknown) => undefined),
  // An agent that has not answered yet.
  callAgent: vi.fn(() => new Promise<never>(() => undefined)),
}));

vi.mock("../../runtime/src/flowdown/store/runs.js", async (importOriginal) => ({
  NON_TERMINAL_RUN_STATUSES: (await importOriginal<typeof import("../../runtime/src/flowdown/store/runs.js")>())
    .NON_TERMINAL_RUN_STATUSES,
  getRun: (runId: string) =>
    runId === "parent-run"
      ? {
          id: runId,
          status: mocks.parent.status,
          workspaceId: "workspace",
          triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
          artifactSnapshot: { command: process.execPath, env: mocks.parent.env },
        }
      : null,
}));

vi.mock("../../runtime/src/gateway/player-one-registrations/runtime/resumeRunner.js", () => ({
  resumeArtifactRun: mocks.resumeArtifactRun,
}));

vi.mock("../../runtime/src/flowdown/runtime/artifact-runner.js", () => ({
  startArtifactRun: vi.fn(),
  resumeArtifactRun: vi.fn(),
}));

vi.mock("../../runtime/src/flowdown/builds/registry.js", () => ({
  getLatestSuccessfulFlowBuild: vi.fn(() => null),
}));

vi.mock("../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js", () => ({
  callAgent: mocks.callAgent,
  validateJsonSchema: () => ({ valid: true, errors: [] }),
}));

vi.mock("../../runtime/src/gateway/player-one-registrations/runtime/registerRuntimeMethod.js", () => ({
  registerRuntimeMethod: (_api: unknown, method: string, handler: Handler) => {
    mocks.methods.set(method, handler);
  },
}));

import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { buildAcceptanceAgentFixtureEnvironment } from "../../runtime/src/flowdown/builds/acceptance.js";
import { getInternalBus } from "../../runtime/src/flowdown/runtime/event-bus.js";
import { createAsk, getAskByCorrelationId } from "../../runtime/src/flowdown/runtime/pending-asks.js";
import { createWait } from "../../runtime/src/flowdown/runtime/run-waits.js";
import type { FlowEvent } from "../../runtime/src/flowdown/runtime/types.js";
import { askFlow, registerAskVerbs } from "../../runtime/src/gateway/player-one-registrations/runtime/asks.js";
import { startDispatcher, stopDispatcher } from "../../runtime/src/gateway/player-one-registrations/runtime/dispatcher.js";

const SWEEP_MS = 10_000;
const STARTED = "__dispatcherV4Started";
const BUS_EVENT = "runtime_v4.event";
const resultSchema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };

let tmpDb: string;
let events: FlowEvent[];
let logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };

function onBus(payload: unknown): void {
  const event = (payload as { event?: FlowEvent }).event;
  if (event) {
    events.push(event);
  }
}

function askEvents(correlationId: string): Array<[string, unknown]> {
  return events.filter((e) => e.correlationId === correlationId).map((e) => [e.type, e.payload.reason]);
}

function parentAwaits(correlationId: string): void {
  createWait({
    runId: "parent-run",
    invocationId: `inv_${correlationId}`,
    matcher: { kind: "correlation", id: correlationId },
    timeoutMs: null,
  });
}

function resumedWith(): Array<{ type: string; correlationId?: string }> {
  return mocks.resumeArtifactRun.mock.calls.map((call) => {
    const { event } = call[0] as { event: FlowEvent };
    return { type: event.type, correlationId: event.correlationId };
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "ask-sweep-deadlines-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  mocks.parent.status = "running";
  mocks.parent.env = {
    FLOWDOWN_TEST_MODE: "1",
    FLOWDOWN_ACCEPTANCE_SMOKE: "1",
    FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS: "1",
    ...buildAcceptanceAgentFixtureEnvironment({
      tape: [{ for: "ask_flow:flowName=quote-child:step=request-quote", payload: { ok: true } }],
      required: true,
    }),
  };
  events = [];
  // One dispatcher bus listener per test: the bus is process-shared, and the
  // dispatcher subscribes once per process behind this flag.
  getInternalBus().removeAllListeners(BUS_EVENT);
  delete (globalThis as Record<string, unknown>)[STARTED];
  logger = { info: vi.fn(), warn: vi.fn() };
  startDispatcher({ on: vi.fn(), logger } as never);
  getInternalBus().on(BUS_EVENT, onBus);
});

afterEach(() => {
  stopDispatcher();
  getInternalBus().removeAllListeners(BUS_EVENT);
  delete (globalThis as Record<string, unknown>)[STARTED];
  vi.useRealTimers();
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe("the ask sweep ends an ask only at a deadline it declared", () => {
  it("keeps an agent ask, which has no idle timer, open through every sweep until its hard timeout", async () => {
    registerAskVerbs({} as never);
    const askAgent = mocks.methods.get("flow.runtime.askAgent");
    if (!askAgent) {
      throw new Error("flow.runtime.askAgent was not registered");
    }
    const { correlationId } = (await askAgent({
      runId: "parent-run",
      prompt: "Classify this",
      schema: resultSchema,
      hardTimeoutMs: 45_000,
    })) as { correlationId: string };
    parentAwaits(correlationId);

    await vi.advanceTimersByTimeAsync(4 * SWEEP_MS);
    expect(getAskByCorrelationId(correlationId)?.status).toBe("open");
    expect(askEvents(correlationId)).toEqual([]);
    expect(mocks.resumeArtifactRun).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(getAskByCorrelationId(correlationId)).toMatchObject({ status: "timed_out", failureReason: "hard_deadline" });
    expect(askEvents(correlationId)).toEqual([["ask.timeout", "hard_deadline"]]);
    expect(resumedWith()).toEqual([{ type: "ask.timeout", correlationId }]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("still times out a human ask at its positive idle timeout", async () => {
    const ask = createAsk({
      correlationId: "cor_human_idle",
      kind: "human",
      ownerRunId: "parent-run",
      target: { kind: "session", sessionKey: "agent:main:telegram:1" },
      schema: resultSchema,
      idleTimeoutMs: 15_000,
      hardTimeoutMs: 24 * 3600_000,
    });
    parentAwaits(ask.correlationId);

    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(getAskByCorrelationId(ask.correlationId)?.status).toBe("open");

    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(getAskByCorrelationId(ask.correlationId)).toMatchObject({ status: "timed_out", failureReason: "idle" });
    expect(askEvents(ask.correlationId)).toEqual([["ask.timeout", "idle"]]);
    expect(resumedWith()).toEqual([{ type: "ask.timeout", correlationId: ask.correlationId }]);
  });

  it("completes an acceptance ask_flow whose parent takes longer than a sweep to suspend on it", async () => {
    const { correlationId } = await askFlow({} as never, {
      runId: "parent-run",
      flowName: "quote-child",
      input: {},
      schema: resultSchema,
      callerStep: "request-quote",
      hardTimeoutMs: 120_000,
      idempotencyKey: "cor_slow_parent",
    });

    // Two sweeps, and well past the 5 s delivery used to allow.
    await vi.advanceTimersByTimeAsync(2 * SWEEP_MS + 5_000);
    expect(getAskByCorrelationId(correlationId)?.status).toBe("open");
    expect(askEvents(correlationId)).toEqual([]);

    parentAwaits(correlationId);
    mocks.parent.status = "suspended";
    await vi.advanceTimersByTimeAsync(1_000);

    expect(getAskByCorrelationId(correlationId)).toMatchObject({ status: "completed", resultPayload: { ok: true } });
    expect(askEvents(correlationId)).toEqual([["ask.completed", undefined]]);
    expect(resumedWith()).toEqual([{ type: "ask.completed", correlationId }]);

    // Nothing reaps it afterwards.
    await vi.advanceTimersByTimeAsync(3 * SWEEP_MS);
    expect(askEvents(correlationId)).toEqual([["ask.completed", undefined]]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("times out an acceptance ask_flow at its hard timeout when the parent never suspends on it", async () => {
    const { correlationId } = await askFlow({} as never, {
      runId: "parent-run",
      flowName: "quote-child",
      input: {},
      schema: resultSchema,
      callerStep: "request-quote",
      hardTimeoutMs: 25_000,
      idempotencyKey: "cor_never_suspends",
    });

    await vi.advanceTimersByTimeAsync(2 * SWEEP_MS);
    expect(getAskByCorrelationId(correlationId)?.status).toBe("open");
    expect(askEvents(correlationId)).toEqual([]);

    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(getAskByCorrelationId(correlationId)).toMatchObject({ status: "timed_out", failureReason: "hard_deadline" });
    expect(askEvents(correlationId)).toEqual([["ask.timeout", "hard_deadline"]]);

    // The parent suspends on it only now. Delivery stopped with the ask, so no
    // completion follows the timeout.
    parentAwaits(correlationId);
    mocks.parent.status = "suspended";
    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(askEvents(correlationId)).toEqual([["ask.timeout", "hard_deadline"]]);
    expect(mocks.resumeArtifactRun).not.toHaveBeenCalled();
  });
});
