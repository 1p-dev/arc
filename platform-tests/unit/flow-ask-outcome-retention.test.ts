/**
 * An ask that settles before its parent has registered a wait on it is not lost
 * (#891, "retain completion by correlation").
 *
 * The parent can register its wait only after the ask call has returned, so a
 * fast agent reply, a sweep timeout or a quick human answer can settle the ask
 * first. The dispatcher used to find no wait and drop the outcome, and the
 * parent waited until its own timeout. Now the outcome event is kept on the
 * ask's row and replayed, once, when the parent registers the wait.
 *
 * Real: a temp SQLite database with the runs, pending_asks and flow_run_waits
 * tables, the dispatcher (bus, dispatch and sweep on fake timers), the
 * `flow.runtime.awaitRegister` and `flow.runtime.askAgent` verbs. Mocked: the
 * resume (the proof the parent was woken, by which event and how often) and the
 * agent call.
 */
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (params: Record<string, unknown>) => Promise<unknown>;

const mocks = vi.hoisted(() => ({
  methods: new Map<string, (params: Record<string, unknown>) => Promise<unknown>>(),
  resumeArtifactRun: vi.fn(async (_params: unknown) => undefined),
  callAgent: vi.fn(),
}));

vi.mock("../../runtime/src/gateway/player-one-registrations/runtime/resumeRunner.js", () => ({
  resumeArtifactRun: mocks.resumeArtifactRun,
}));

vi.mock("../../runtime/src/flowdown/runtime/artifact-runner.js", () => ({
  startArtifactRun: vi.fn(),
  resumeArtifactRun: vi.fn(),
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
import { getInternalBus } from "../../runtime/src/flowdown/runtime/event-bus.js";
import { createAsk, getAskByCorrelationId } from "../../runtime/src/flowdown/runtime/pending-asks.js";
import { listOpenWaits } from "../../runtime/src/flowdown/runtime/run-waits.js";
import type { FlowEvent } from "../../runtime/src/flowdown/runtime/types.js";
import { applyTransition, createRun } from "../../runtime/src/flowdown/store/runs.js";
import { registerAskVerbs } from "../../runtime/src/gateway/player-one-registrations/runtime/asks.js";
import { startDispatcher, stopDispatcher } from "../../runtime/src/gateway/player-one-registrations/runtime/dispatcher.js";
import { registerCoreVerbs } from "../../runtime/src/gateway/player-one-registrations/runtime/verbs.js";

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

function method(name: string): Handler {
  const handler = mocks.methods.get(name);
  if (!handler) {
    throw new Error(`${name} was not registered`);
  }
  return handler;
}

function parentRun(): string {
  return createRun({
    flowName: "parent",
    flowPath: "/tmp/parent.flow.md",
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
    workspaceId: "ws_test",
    projectId: DEFAULT_PROJECT_ID,
    artifactSnapshot: { cwd: "/tmp/nowhere", entry: "artifact.mjs" },
  }).id;
}

async function awaitAsk(runId: string, correlationId: string): Promise<void> {
  await method("flow.runtime.awaitRegister")({ runId, match: { kind: "correlation", id: correlationId } });
}

function wakes(): Array<{ runId: string; type: string; eventId: string; correlationId?: string }> {
  return mocks.resumeArtifactRun.mock.calls.map((call) => {
    const { runId, event } = call[0] as { runId: string; event: FlowEvent };
    return { runId, type: event.type, eventId: event.id, correlationId: event.correlationId };
  });
}

function published(correlationId: string, type: string): FlowEvent[] {
  return events.filter((event) => event.correlationId === correlationId && event.type === type);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "ask-outcome-retention-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  events = [];
  getInternalBus().removeAllListeners(BUS_EVENT);
  delete (globalThis as Record<string, unknown>)[STARTED];
  logger = { info: vi.fn(), warn: vi.fn() };
  startDispatcher({ on: vi.fn(), logger } as never);
  getInternalBus().on(BUS_EVENT, onBus);
  registerCoreVerbs({} as never);
  registerAskVerbs({} as never);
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

describe("an ask that settles before its parent waits on it", () => {
  it("replays an agent reply that lands before the wait, exactly once", async () => {
    const runId = parentRun();
    mocks.callAgent.mockResolvedValue({ status: "completed", data: { ok: true } });
    const { correlationId } = (await method("flow.runtime.askAgent")({
      runId,
      prompt: "Classify this",
      schema: resultSchema,
    })) as { correlationId: string };
    await vi.advanceTimersByTimeAsync(0);

    // Settled, published, and nobody was waiting.
    expect(getAskByCorrelationId(correlationId)?.status).toBe("completed");
    const [completion] = published(correlationId, "ask.completed");
    expect(completion).toBeDefined();
    expect(wakes()).toEqual([]);

    await awaitAsk(runId, correlationId);
    expect(wakes()).toEqual([{ runId, type: "ask.completed", eventId: completion.id, correlationId }]);
    expect(listOpenWaits({ runId })).toEqual([]);

    // A second wait on the same ask gets nothing: it was delivered.
    await awaitAsk(runId, correlationId);
    await vi.advanceTimersByTimeAsync(3 * SWEEP_MS);
    expect(wakes()).toHaveLength(1);
    expect(listOpenWaits({ runId })).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("replays a flow ask's hard timeout that the sweep published before the wait", async () => {
    const runId = parentRun();
    const ask = createAsk({
      kind: "flow",
      ownerRunId: runId,
      target: { flowName: "child" },
      schema: resultSchema,
      hardTimeoutMs: 5_000,
    });
    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(getAskByCorrelationId(ask.correlationId)).toMatchObject({ status: "timed_out", failureReason: "hard_deadline" });
    expect(wakes()).toEqual([]);

    await awaitAsk(runId, ask.correlationId);
    expect(wakes()).toEqual([
      expect.objectContaining({ runId, type: "ask.timeout", correlationId: ask.correlationId }),
    ]);
  });

  it("replays a human ask's idle timeout that the sweep published before the wait", async () => {
    const runId = parentRun();
    const ask = createAsk({
      kind: "human",
      ownerRunId: runId,
      target: { kind: "session", sessionKey: "agent:main:telegram:1" },
      schema: resultSchema,
      idleTimeoutMs: 1_000,
      hardTimeoutMs: 24 * 3600_000,
    });
    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(getAskByCorrelationId(ask.correlationId)).toMatchObject({ status: "timed_out", failureReason: "idle" });

    await awaitAsk(runId, ask.correlationId);
    expect(wakes()).toEqual([
      expect.objectContaining({ runId, type: "ask.timeout", correlationId: ask.correlationId }),
    ]);
  });

  it("replays an ask awaited inside an any_of", async () => {
    const runId = parentRun();
    mocks.callAgent.mockResolvedValue({ status: "completed", data: { ok: true } });
    const { correlationId } = (await method("flow.runtime.askAgent")({
      runId,
      prompt: "Classify this",
      schema: resultSchema,
    })) as { correlationId: string };
    await vi.advanceTimersByTimeAsync(0);

    await method("flow.runtime.awaitRegister")({
      runId,
      match: {
        kind: "any_of",
        matchers: [
          { kind: "correlation", id: correlationId },
          { kind: "timer", at: new Date(Date.now() + 3600_000).toISOString() },
        ],
      },
    });
    expect(wakes()).toEqual([expect.objectContaining({ runId, type: "ask.completed", correlationId })]);
  });

  it("does not keep an outcome a wait already received, so a late duplicate is never delivered", async () => {
    const runId = parentRun();
    let reply: (value: unknown) => void = () => undefined;
    mocks.callAgent.mockReturnValue(new Promise((resolve) => (reply = resolve)));
    const { correlationId } = (await method("flow.runtime.askAgent")({
      runId,
      prompt: "Classify this",
      schema: resultSchema,
      hardTimeoutMs: 5_000,
    })) as { correlationId: string };
    await awaitAsk(runId, correlationId);

    // The sweep times the ask out, and the waiting parent receives that.
    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(wakes()).toEqual([expect.objectContaining({ type: "ask.timeout", correlationId })]);

    // The agent's own timeout reports it again, after the parent was woken.
    reply({ status: "timed_out", timedOut: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(published(correlationId, "ask.timeout")).toHaveLength(2);

    await awaitAsk(runId, correlationId);
    expect(wakes()).toHaveLength(1);
  });

  it("drops a kept outcome once the parent run has ended", async () => {
    const runId = parentRun();
    const ask = createAsk({
      kind: "flow",
      ownerRunId: runId,
      target: { flowName: "child" },
      schema: resultSchema,
      hardTimeoutMs: 5_000,
    });
    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(published(ask.correlationId, "ask.timeout")).toHaveLength(1);

    await applyTransition(runId, (current) => ({
      runAfter: { ...current, status: "stopped", completedAt: new Date().toISOString(), terminalReason: "test" },
      events: [],
    }));
    await vi.advanceTimersByTimeAsync(SWEEP_MS);

    await awaitAsk(runId, ask.correlationId);
    expect(wakes()).toEqual([]);
  });

  it("replays only to the run that owns the ask", async () => {
    const owner = parentRun();
    const stranger = parentRun();
    const ask = createAsk({
      kind: "flow",
      ownerRunId: owner,
      target: { flowName: "child" },
      schema: resultSchema,
      hardTimeoutMs: 5_000,
    });
    await vi.advanceTimersByTimeAsync(SWEEP_MS);

    await awaitAsk(stranger, ask.correlationId);
    expect(wakes()).toEqual([]);

    await awaitAsk(owner, ask.correlationId);
    expect(wakes()).toEqual([
      expect.objectContaining({ runId: owner, type: "ask.timeout", correlationId: ask.correlationId }),
    ]);
    expect(listOpenWaits({ runId: stranger })).toHaveLength(1);
  });
});
