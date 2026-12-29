import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { TURN_GIVEN_BACK } from "../../infra/run-error-code.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { CommandLaneWithdrawnError, enqueueCommandInLane, getQueueSize } from "../../process/command-queue.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { resolveSessionLane } from "../pi-embedded-runner/lanes.js";
import { createEmbeddedRunQueueHandle, stopEmbeddedRun } from "../pi-embedded-runner/run/queue-handle.js";
import { guardStreamAfterRunAbort } from "../pi-embedded-runner/run/run-abort-stream-guard.js";
import {
  __testing,
  beginPendingSessionTurn,
  clearActiveEmbeddedRun,
  setActiveEmbeddedRun,
} from "../pi-embedded-runner/runs.js";
import { __testingArmedSteers, cancelArmedSteer } from "../steering-armed.js";
import {
  __testingPendingSteers,
  flushPendingMidTurnSteersForSession,
  notifyMidTurnSteerDrained,
  type MidTurnSteerLostReason,
} from "../steering-pending.js";
import { steerIntoActiveRun, withdrawMidTurnSteer } from "../steering.js";
import { createTestModelRuntime } from "../test-helpers/pi-test-model-runtime.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { SessionInputTurnFailedError } from "./outage-retry.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import { type QueuedSessionInput, SessionInputRefusedError } from "./types.js";

/**
 * After a Stop that leaves the operator's messages waiting, a non-composer turn already handed out to the session lane
 * and not yet started is withdrawn from the lane and returned to the input queue with no attempt spent, so the
 * operator's messages run first and the agent's message runs once afterwards. A turn that has already started is not
 * taken back. Driven on real pi sessions, queue handles, steering queues, and command lanes.
 */

const SESSION_KEY = "agent:main:webchat:stop-operator-first";
const SESSION_ID = "session-stop-operator-first";
const OPERATOR: InputProvenance = { kind: "external_user", sourceChannel: "webchat", origin: "operator" };
const EDITOR = { ownerAuthority: true as const };

const usage: AssistantMessage["usage"] = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-completions"> = {
  id: "stop-order-model",
  name: "Stop order model",
  api: "openai-completions",
  provider: "stop-order-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    stopReason,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    timestamp: 3,
  };
}

function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => (block && typeof block === "object" && "text" in block ? String(block.text) : ""))
    .join("\n");
}

function createControlledTurn(steps = 1) {
  const calls: string[][] = [];
  let stepIndex = 0;
  const stepStartedResolvers: Array<() => void> = [];
  const stepReleaseResolvers: Array<() => void> = [];
  const stepStarted: Array<Promise<void>> = [];
  const stepCanFinish: Array<Promise<void>> = [];

  const ensureStep = (idx: number) => {
    while (stepStarted.length <= idx) {
      let start!: () => void;
      let finish!: () => void;
      stepStarted.push(
        new Promise<void>((resolve) => {
          start = resolve;
        }),
      );
      stepCanFinish.push(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      stepStartedResolvers.push(start);
      stepReleaseResolvers.push(finish);
    }
  };
  ensureStep(0);

  const probeTool = {
    name: "probe",
    label: "probe",
    description: "Wait until released",
    parameters: Type.Object({}),
    execute: async () => {
      const idx = stepIndex;
      stepIndex += 1;
      ensureStep(idx);
      stepStartedResolvers[idx]?.();
      await stepCanFinish[idx];
      return { content: [{ type: "text" as const, text: `PROBE_OK_${idx}` }], details: {} };
    },
  } satisfies ToolDefinition;

  const streamFn: StreamFn = (_model, context) => {
    calls.push(context.messages.map(messageText));
    const stream = createAssistantMessageEventStream();
    const callIdx = calls.length;
    const message =
      callIdx <= steps
        ? assistant([{ type: "toolCall", id: `probe-call-${callIdx}`, name: "probe", arguments: {} }], "toolUse")
        : assistant([{ type: "text", text: "FINAL_OK" }], "stop");
    stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
    stream.end();
    return stream;
  };

  return {
    probeTool,
    streamFn,
    calls,
    waitStepStarted: (idx = 0) => {
      ensureStep(idx);
      return stepStarted[idx];
    },
    releaseStep: (idx = 0) => {
      ensureStep(idx);
      stepReleaseResolvers[idx]?.();
    },
    releaseAll: () => {
      for (const resolve of stepReleaseResolvers) {
        resolve();
      }
    },
  };
}

type ActivePiRun = {
  label: string;
  session: AgentSession;
  turn: ReturnType<typeof createControlledTurn>;
  runAbortController: AbortController;
  done: Promise<void>;
  stop: (reason?: string) => boolean;
  setCompacting: (compacting: boolean) => void;
};

let runCounter = 0;

function createRealLaneHarness(options: { failTurnOf?: string } = {}) {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  const sessions: AgentSession[] = [];
  const runs: ActivePiRun[] = [];
  const handedOver: string[] = [];
  const laneRuns: Array<Promise<void>> = [];
  const userMessagePersistedListeners = new Set<(message: { sessionKey?: string; clientMessageId: string }) => void>();
  const emitUserMessagePersisted = (message: { sessionKey?: string; clientMessageId: string }) => {
    for (const listener of userMessagePersistedListeners) {
      listener(message);
    }
  };

  const runPiTurnInLane = async (params: {
    label: string;
    promptText: string;
    steps?: number;
    operator?: boolean;
    withdrawSignal?: AbortSignal;
    onStarted?: (run: ActivePiRun) => void;
  }): Promise<ActivePiRun> => {
    let startedRun: ActivePiRun | undefined;
    const lanePromise = enqueueCommandInLane(
      resolveSessionLane(SESSION_KEY),
      async () => {
        const turn = createControlledTurn(params.steps ?? 1);
        const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
        const sessionManager = SessionManager.inMemory(`stop-first-${params.label}-${++runCounter}`);
        const resourceLoader = new DefaultResourceLoader({
          cwd: process.cwd(),
          agentDir: process.cwd(),
          settingsManager,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
        });
        const { session } = await createAgentSession({
          cwd: process.cwd(),
          modelRuntime: (await createTestModelRuntime(model)).runtime,
          model,
          noTools: "builtin",
          customTools: [turn.probeTool],
          resourceLoader,
          sessionManager,
          settingsManager,
        });
        sessions.push(session);
        const runAbortController = new AbortController();
        session.agent.streamFunction = guardStreamAfterRunAbort(turn.streamFn, runAbortController.signal);
        session.agent.steeringMode = "all";
        const runId = `run-${params.label}-${runCounter}`;
        let compacting = false;
        const handle = createEmbeddedRunQueueHandle({
          session,
          isCompacting: () => compacting,
          abort: () => {
            stopEmbeddedRun({ session, runAbortController, reason: new Error("aborted") });
          },
          origin: { provider: "webchat" },
          runAbortSignal: runAbortController.signal,
          runId,
        });
        const releaseOrigin = holdRunTurnOrigin(runId, { origin: "operator", passedOn: false }, SESSION_KEY);
        setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "main");
        const unsubscribe = session.subscribe((event) => {
          if (event.type === "message_start" && event.message.role === "user") {
            emitUserMessagePersisted({ sessionKey: SESSION_KEY, clientMessageId: params.label });
          }
          if (event.type === "message_end") {
            const message = event.message;
            queueMicrotask(() => notifyMidTurnSteerDrained(message));
          }
        });
        let resolveDone!: () => void;
        const done = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        const activeRun: ActivePiRun = {
          label: params.label,
          session,
          turn,
          runAbortController,
          done,
          stop: (reason = "stopped") => stopEmbeddedRun({ session, runAbortController, reason: new Error(reason) }),
          setCompacting: (next) => {
            compacting = next;
          },
        };
        startedRun = activeRun;
        runs.push(activeRun);
        params.onStarted?.(activeRun);
        try {
          await session.prompt(params.promptText);
        } catch {
          // Aborted runs settle steers in teardown below.
        } finally {
          unsubscribe();
          releaseOrigin();
          clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
          const lostReason: MidTurnSteerLostReason = runAbortController.signal.aborted ? "aborted" : "ended";
          flushPendingMidTurnSteersForSession(
            SESSION_ID,
            (ref) => session.messages.includes(ref as (typeof session.messages)[number]),
            lostReason,
          );
          resolveDone();
        }
      },
      {
        ...(params.operator ? { operator: true } : {}),
        ...(params.withdrawSignal ? { signal: params.withdrawSignal } : {}),
      },
    );
    laneRuns.push(lanePromise.catch(() => undefined));
    await lanePromise;
    if (!startedRun) {
      throw new Error("turn did not start");
    }
    return startedRun;
  };

  const startStandaloneTurn = (label: string, steps = 1): Promise<ActivePiRun> =>
    new Promise<ActivePiRun>((resolve, reject) => {
      void runPiTurnInLane({
        label,
        promptText: `prompt:${label}`,
        steps,
        onStarted: (run) => resolve(run),
      }).catch(reject);
    });

  const service = createSessionInputDeliveryService({
    store,
    hasPersisted: () => false,
    subscribeUserMessagePersisted: (listener) => {
      userMessagePersistedListeners.add(listener);
      return () => {
        userMessagePersistedListeners.delete(listener);
      };
    },
    trySteer: (item, callbacks) => {
      const input = item.payload.input;
      if (input.kind !== "user") {
        return false;
      }
      const provenance = input.inputProvenance ?? item.payload.steerProvenance;
      return steerIntoActiveRun(SESSION_ID, input.text, {
        source: provenance?.kind === "inter_session" ? "inter_session" : "user",
        sessionKey: item.sessionKey,
        steerId: item.deliveryId,
        clientMessageId: item.idempotencyKey,
        displayText: input.text,
        ...(provenance ? { inputProvenance: provenance } : {}),
        ...(callbacks.onQueued ? { onQueued: callbacks.onQueued } : {}),
        ...(callbacks.onRefused ? { onRejected: callbacks.onRefused } : {}),
        onDrained: callbacks.onDrained,
        onLost: callbacks.onLost,
        ...(callbacks.onArmed
          ? {
              nextRun: {
                sessionKey: item.sessionKey,
                onArmed: callbacks.onArmed,
                ...(callbacks.onExpired ? { onExpired: callbacks.onExpired } : {}),
              },
            }
          : {}),
      });
    },
    withdrawSteer: (deliveryId) => withdrawMidTurnSteer(deliveryId),
    releaseArmedSteer: (item: QueuedSessionInput) => void cancelArmedSteer(item.deliveryId),
    runTurn: async (item, _signal, onDispatchStart, withdrawSignal) => {
      const release = beginPendingSessionTurn(item.sessionKey);
      onDispatchStart();
      try {
        if (item.idempotencyKey === options.failTurnOf) {
          throw new SessionInputRefusedError("message failed");
        }
        handedOver.push(item.idempotencyKey);
        const promptText = item.payload.input.kind === "user" ? item.payload.input.text : item.idempotencyKey;
        await runPiTurnInLane({
          label: item.idempotencyKey,
          promptText,
          steps: 1,
          operator: item.composerItem === true,
          withdrawSignal,
        });
      } catch (error) {
        if (error instanceof CommandLaneWithdrawnError && withdrawSignal?.aborted) {
          throw new SessionInputTurnFailedError(String(error), undefined, undefined, TURN_GIVEN_BACK);
        }
        throw error;
      } finally {
        release();
      }
    },
    appendFailureNotice: async () => {},
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    pollMs: 60_000,
  });
  service.start();

  const stopReply = (run: ActivePiRun) => {
    run.stop("stopped");
    const before = service.getComposerQueueSnapshot(SESSION_KEY);
    service.pauseComposerQueue({
      sessionKey: SESSION_KEY,
      pauseReason: before.pauseReason ?? "user",
      revertUnread: true,
      ...(before.paused ? {} : { unannounced: true }),
    });
    if (!before.paused) {
      service.resumeComposerQueue({ sessionKey: SESSION_KEY, keepFailed: true, withdrawWaitingTurn: true });
    }
    run.turn.releaseAll();
  };

  return {
    db,
    store,
    service,
    runs,
    handedOver,
    startStandaloneTurn,
    operatorWrites: (key: string, text = key, steerMode: "interrupt" | "defer" = "interrupt") =>
      service.enqueueComposerMessage({
        delivery: {
          sessionKey: SESSION_KEY,
          idempotencyKey: key,
          input: { kind: "user", text },
          steerMode,
        },
        displayText: text,
        steerMode,
        steerProvenance: OPERATOR,
        operatorConnection: true,
        composerAuthor: EDITOR,
      }),
    agentWrites: (key: string, text = key, steerMode: "interrupt" | "defer" = "defer") =>
      service.deliver({
        sessionKey: SESSION_KEY,
        idempotencyKey: key,
        input: {
          kind: "user",
          text,
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
        },
        steerMode,
      }),
    stopReply,
    cleanup: async () => {
      for (const run of runs) {
        run.turn.releaseAll();
        run.stop("cleanup");
      }
      service.stop();
      await Promise.allSettled(laneRuns);
      for (const session of sessions) {
        session.dispose();
      }
      db.close();
    },
  };
}

const activeHarnesses: Array<ReturnType<typeof createRealLaneHarness>> = [];

afterEach(async () => {
  for (const harness of activeHarnesses.splice(0)) {
    await harness.cleanup();
  }
  __testingArmedSteers.reset();
  __testingPendingSteers.reset();
  __testing.resetActiveEmbeddedRuns();
  resetRunTurnOriginsForTest();
  const lane = resolveSessionLane(SESSION_KEY);
  while (getQueueSize(lane) > 0) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
});

function countOccurrences(calls: string[][], needle: string): number {
  const lastCall = calls.at(-1) ?? [];
  return lastCall.filter((entry) => entry.includes(needle)).length;
}

describe("after a Stop with operator messages waiting, a handed-out agent turn goes back to the queue", () => {
  it("runs the operator's messages together before an agent's message already waiting in the lane, then runs the agent's once", async () => {
    const harness = createRealLaneHarness();
    activeHarnesses.push(harness);

    const reply1 = await harness.startStandaloneTurn("reply-1", 1);
    await reply1.turn.waitStepStarted(0);

    // Agent's message is handed out and waiting in the real session lane BEFORE the operator writes.
    const agentDelivery = harness.agentWrites("agent-1", "AGENT_MSG_1");
    await harness.service.drainNow();
    await vi.waitFor(() => {
      expect(harness.handedOver).toEqual(["agent-1"]);
      expect(getQueueSize(resolveSessionLane(SESSION_KEY))).toBe(2);
    });

    harness.operatorWrites("op-1", "FIRST_OPERATOR_MSG");
    harness.operatorWrites("op-2", "SECOND_OPERATOR_MSG");
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered", "steered"]);
    });

    // Stop cuts reply-1; agent-1 must be taken out of the lane with 0 attempts spent so op-1 (+ op-2) go first.
    harness.stopReply(reply1);
    await reply1.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
    const opRun = harness.runs[1];
    expect(opRun.label).toBe("op-1");
    expect(harness.store.get(agentDelivery.deliveryId)).toMatchObject({ attempts: 0 });
    expect(harness.store.get(agentDelivery.deliveryId)?.leaseOwner).toBeUndefined();

    await opRun.turn.waitStepStarted(0);
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered"]);
    });
    opRun.turn.releaseStep(0);
    await opRun.done;

    // Agent's message runs after the operator's, exactly once.
    await vi.waitFor(() => expect(harness.runs).toHaveLength(3));
    const agentRun = harness.runs[2];
    expect(agentRun.label).toBe("agent-1");
    await agentRun.turn.waitStepStarted(0);
    agentRun.turn.releaseStep(0);
    await agentRun.done;
    await harness.service.waitForIdle();

    expect(harness.runs.map((run) => run.label)).toEqual(["reply-1", "op-1", "agent-1"]);
    expect(countOccurrences(opRun.turn.calls, "FIRST_OPERATOR_MSG")).toBe(1);
    expect(countOccurrences(opRun.turn.calls, "SECOND_OPERATOR_MSG")).toBe(1);
    expect(countOccurrences(agentRun.turn.calls, "AGENT_MSG_1")).toBe(1);
    expect(harness.handedOver).toEqual(["agent-1", "op-1", "agent-1"]);
    expect(harness.store.countQueued()).toBe(0);
  });

  it("also withdraws the waiting agent turn when the operator's first message runs as its own deferred turn", async () => {
    const harness = createRealLaneHarness();
    activeHarnesses.push(harness);

    const reply1 = await harness.startStandaloneTurn("reply-1", 1);
    await reply1.turn.waitStepStarted(0);

    const agentDelivery = harness.agentWrites("agent-1", "AGENT_BEFORE_DEFER");
    await harness.service.drainNow();
    await vi.waitFor(() => expect(getQueueSize(resolveSessionLane(SESSION_KEY))).toBe(2));

    harness.operatorWrites("op-defer", "DEFERRED_OPERATOR_MSG", "defer");
    harness.operatorWrites("op-after", "AFTER_DEFER_MSG", "interrupt");

    harness.stopReply(reply1);
    await reply1.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
    const opRun = harness.runs[1];
    expect(opRun.label).toBe("op-defer");
    expect(harness.store.get(agentDelivery.deliveryId)).toMatchObject({ attempts: 0 });
    expect(harness.store.get(agentDelivery.deliveryId)?.leaseOwner).toBeUndefined();

    await opRun.turn.waitStepStarted(0);
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered"]);
    });
    opRun.turn.releaseStep(0);
    await opRun.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(3));
    const agentRun = harness.runs[2];
    expect(agentRun.label).toBe("agent-1");
    await agentRun.turn.waitStepStarted(0);
    agentRun.turn.releaseStep(0);
    await agentRun.done;
    await harness.service.waitForIdle();

    expect(harness.runs.map((run) => run.label)).toEqual(["reply-1", "op-defer", "agent-1"]);
    expect(countOccurrences(opRun.turn.calls, "DEFERRED_OPERATOR_MSG")).toBe(1);
    expect(countOccurrences(opRun.turn.calls, "AFTER_DEFER_MSG")).toBe(1);
    expect(countOccurrences(agentRun.turn.calls, "AGENT_BEFORE_DEFER")).toBe(1);
    expect(harness.store.countQueued()).toBe(0);
  });

  it("takes back a second agent message armed behind the withdrawn turn so it cannot steal the operator's turn", async () => {
    const harness = createRealLaneHarness();
    activeHarnesses.push(harness);

    const reply1 = await harness.startStandaloneTurn("reply-1", 1);
    await reply1.turn.waitStepStarted(0);
    // While reply-1 is compacting, interrupt steers arm for the next turn rather than joining reply-1.
    reply1.setCompacting(true);

    // Agent-1 is handed out to the session lane; agent-2 arms on the busy lane behind it.
    const agent1 = harness.agentWrites("agent-1", "AGENT_FIRST_MSG", "defer");
    await harness.service.drainNow();
    await vi.waitFor(() => expect(getQueueSize(resolveSessionLane(SESSION_KEY))).toBe(2));

    harness.agentWrites("agent-2", "AGENT_SECOND_MSG", "interrupt");
    await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));

    // Operator writes while reply-1 is still compacting, then presses Stop.
    harness.operatorWrites("op-1", "OPERATOR_WINS_MSG");
    expect(harness.service.getComposerQueueSnapshot(SESSION_KEY).items).toHaveLength(1);

    harness.stopReply(reply1);
    await reply1.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
    const opRun = harness.runs[1];
    expect(opRun.label).toBe("op-1");
    expect(harness.store.get(agent1.deliveryId)).toMatchObject({ attempts: 0 });
    expect(harness.store.get(agent1.deliveryId)?.leaseOwner).toBeUndefined();
    await opRun.turn.waitStepStarted(0);
    opRun.turn.releaseStep(0);
    await opRun.done;

    // Operator's turn must NOT have consumed AGENT_SECOND_MSG.
    expect(countOccurrences(opRun.turn.calls, "OPERATOR_WINS_MSG")).toBe(1);
    expect(countOccurrences(opRun.turn.calls, "AGENT_SECOND_MSG")).toBe(0);

    // Agent-1 runs next (and agent-2 runs with or after it), each exactly once.
    await vi.waitFor(() => expect(harness.runs.length).toBeGreaterThanOrEqual(3));
    expect(harness.runs[2].label).toBe("agent-1");
    await vi.waitFor(() => {
      for (const run of harness.runs) {
        run.turn.releaseAll();
      }
      expect(harness.store.countQueued()).toBe(0);
    });
    await harness.service.waitForIdle();
    const allCalls = harness.runs.slice(1).flatMap((run) => run.turn.calls.at(-1) ?? []);
    expect(allCalls.filter((entry) => entry.includes("AGENT_FIRST_MSG"))).toHaveLength(1);
    expect(allCalls.filter((entry) => entry.includes("AGENT_SECOND_MSG"))).toHaveLength(1);
  });

  it("does not withdraw an agent turn that has already started running", async () => {
    const harness = createRealLaneHarness();
    activeHarnesses.push(harness);

    harness.agentWrites("agent-started", "ALREADY_STARTED_AGENT");
    await harness.service.drainNow();

    // Wait until agent-started has actually started in the lane and entered its tool step.
    await vi.waitFor(() => expect(harness.runs).toHaveLength(1));
    const agentRun = harness.runs[0];
    expect(agentRun.label).toBe("agent-started");
    await agentRun.turn.waitStepStarted(0);

    harness.operatorWrites("op-while-started", "OPERATOR_WHILE_STARTED");
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered"]);
    });

    // Triggering composer resume / operator-first withdrawal must NOT take back the already-started turn.
    harness.service.resumeComposerQueue({ sessionKey: SESSION_KEY, keepFailed: true, withdrawWaitingTurn: true });
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(agentRun.runAbortController.signal.aborted).toBe(false);
    agentRun.turn.releaseStep(0);
    await agentRun.done;
    await harness.service.waitForIdle();

    expect(harness.runs.map((run) => run.label)).toEqual(["agent-started"]);
    expect(harness.handedOver).toEqual(["agent-started"]);
    expect(countOccurrences(agentRun.turn.calls, "ALREADY_STARTED_AGENT")).toBe(1);
    expect(countOccurrences(agentRun.turn.calls, "OPERATOR_WHILE_STARTED")).toBe(1);
    expect(harness.store.countQueued()).toBe(0);
  });

  it.each(["paused", "empty", "held-alone"] as const)(
    "leaves the waiting agent turn in the lane when Stop leaves no runnable operator messages (%s)",
    async (mode) => {
      const harness = createRealLaneHarness({ failTurnOf: mode === "held-alone" ? "op-broken" : undefined });
      activeHarnesses.push(harness);

      if (mode === "held-alone") {
        harness.operatorWrites("op-broken", "BROKEN_MSG", "defer");
        await harness.service.drainNow();
        await vi.waitFor(() => {
          const item = harness.service.getComposerQueueSnapshot(SESSION_KEY).items[0];
          expect(item?.state).toBe("failed");
        });
      }

      const reply1 = await harness.startStandaloneTurn("reply-1", 1);
      await reply1.turn.waitStepStarted(0);

      harness.agentWrites("agent-stays", "AGENT_STAYS_IN_LANE");
      await harness.service.drainNow();
      await vi.waitFor(() => expect(getQueueSize(resolveSessionLane(SESSION_KEY))).toBe(2));

      if (mode === "paused") {
        harness.operatorWrites("op-paused", "PAUSED_OP_MSG", "defer");
        harness.service.pauseComposerQueue({ sessionKey: SESSION_KEY, pauseReason: "user", revertUnread: true });
        expect(harness.service.getComposerQueueSnapshot(SESSION_KEY).paused).toBe(true);
      }

      harness.stopReply(reply1);
      await reply1.done;

      await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
      const agentRun = harness.runs[1];
      expect(agentRun.label).toBe("agent-stays");
      await agentRun.turn.waitStepStarted(0);
      agentRun.turn.releaseStep(0);
      await agentRun.done;

      expect(harness.handedOver.filter((id) => id === "agent-stays")).toHaveLength(1);
    },
  );

  it("does not withdraw a waiting agent turn when the queued composer head is not the operator's", async () => {
    const harness = createRealLaneHarness();
    activeHarnesses.push(harness);

    const reply1 = await harness.startStandaloneTurn("reply-1", 1);
    await reply1.turn.waitStepStarted(0);

    harness.agentWrites("agent-1", "AGENT_FIRST_NON_OP");
    await harness.service.drainNow();
    await vi.waitFor(() => expect(getQueueSize(resolveSessionLane(SESSION_KEY))).toBe(2));

    // A non-operator connection (e.g. a non-owner app or write-only client) queues a composer row.
    harness.service.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION_KEY,
        idempotencyKey: "non-op-msg",
        input: { kind: "user", text: "NON_OPERATOR_MSG" },
        steerMode: "defer",
      },
      displayText: "NON_OPERATOR_MSG",
      steerMode: "defer",
      composerAuthor: { ownerAuthority: false },
    });

    expect(harness.service.withdrawWaitingTurnForOperator(SESSION_KEY)).toBe(false);
    harness.stopReply(reply1);
    await reply1.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
    const nextRun = harness.runs[1];
    expect(nextRun.label).toBe("agent-1");
    await nextRun.turn.waitStepStarted(0);
    nextRun.turn.releaseStep(0);
    await nextRun.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(3));
    const thirdRun = harness.runs[2];
    expect(thirdRun.label).toBe("non-op-msg");
    await thirdRun.turn.waitStepStarted(0);
    thirdRun.turn.releaseStep(0);
    await thirdRun.done;
    await harness.service.waitForIdle();
  });

  it("does not withdraw a waiting agent turn on a plain composer queue resume", async () => {
    const harness = createRealLaneHarness();
    activeHarnesses.push(harness);

    const reply1 = await harness.startStandaloneTurn("reply-1", 1);
    await reply1.turn.waitStepStarted(0);

    harness.agentWrites("agent-1", "AGENT_BEFORE_RESUME");
    await harness.service.drainNow();
    await vi.waitFor(() => expect(getQueueSize(resolveSessionLane(SESSION_KEY))).toBe(2));

    harness.operatorWrites("op-resumed", "RESUMED_OP_MSG", "defer");
    harness.service.pauseComposerQueue({ sessionKey: SESSION_KEY, pauseReason: "user", revertUnread: true });

    // Plain resume (e.g. chat.queue.resume) is not an operator Stop and must leave the handed-out lane turn alone.
    harness.service.resumeComposerQueue({ sessionKey: SESSION_KEY });
    reply1.turn.releaseStep(0);
    await reply1.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
    const nextRun = harness.runs[1];
    expect(nextRun.label).toBe("agent-1");
    await nextRun.turn.waitStepStarted(0);
    nextRun.turn.releaseStep(0);
    await nextRun.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(3));
    const thirdRun = harness.runs[2];
    expect(thirdRun.label).toBe("op-resumed");
    await thirdRun.turn.waitStepStarted(0);
    thirdRun.turn.releaseStep(0);
    await thirdRun.done;
    await harness.service.waitForIdle();
  });

  it("re-offers a reverted operator steer when withdrawWaitingTurnForOperator tracked the head before pause and resume", async () => {
    const harness = createRealLaneHarness();
    activeHarnesses.push(harness);

    // An already-started non-composer turn is streaming at step 0 and remains tracked in inFlightTurns.
    harness.agentWrites("agent-started", "AGENT_RUNNING");
    await harness.service.drainNow();
    await vi.waitFor(() => expect(harness.runs).toHaveLength(1));
    const agentRun = harness.runs[0];
    expect(agentRun.label).toBe("agent-started");
    await agentRun.turn.waitStepStarted(0);

    // Operator's interrupt message steers into the running turn.
    harness.operatorWrites("op-steered", "OP_REVERTED_STEER", "interrupt");
    await vi.waitFor(() =>
      expect(harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state)).toEqual([
        "steered",
      ]),
    );

    // Stale-run Stop sequence: withdrawWaitingTurnForOperator tracks op-steered first (recheckOnExit unset),
    // pauseComposerQueue(revertUnread: true) withdraws the steer out of the still-running turn, and
    // resumeComposerQueue(withdrawWaitingTurn: true) calls steerComposerHead with leaving=worker (recheckOnExit=true).
    expect(harness.service.withdrawWaitingTurnForOperator(SESSION_KEY)).toBe(true);
    harness.service.pauseComposerQueue({
      sessionKey: SESSION_KEY,
      pauseReason: "user",
      revertUnread: true,
      unannounced: true,
    });
    harness.service.resumeComposerQueue({
      sessionKey: SESSION_KEY,
      keepFailed: true,
      withdrawWaitingTurn: true,
    });

    // Without ending agent-started, op-steered must be re-offered as a steer once its leaving worker exits.
    await vi.waitFor(() =>
      expect(harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state)).toEqual([
        "steered",
      ]),
    );

    agentRun.turn.releaseStep(0);
    await agentRun.done;
    await harness.service.waitForIdle();

    expect(harness.runs).toHaveLength(1);
    expect(agentRun.turn.calls.length).toBeGreaterThanOrEqual(2);
    expect(agentRun.turn.calls[1].join("\n")).toContain("OP_REVERTED_STEER");
  });

  it("disarms non-composer rows armed beside a turn withdrawn before runTurn starts", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const releasedArmed: string[] = [];
    const ranTurns: string[] = [];
    let expireAgent1: (() => void) | undefined;
    let agent2Armed = false;

    const service = createSessionInputDeliveryService({
      store,
      hasPersisted: () => false,
      trySteer: (item, callbacks) => {
        if (item.idempotencyKey === "agent-1" && !expireAgent1) {
          callbacks.onArmed?.();
          expireAgent1 = () => callbacks.onExpired?.();
          return true;
        }
        if (item.idempotencyKey === "agent-2" && !agent2Armed) {
          agent2Armed = true;
          callbacks.onArmed?.();
          return true;
        }
        return false;
      },
      releaseArmedSteer: (item) => {
        releasedArmed.push(item.idempotencyKey);
      },
      runTurn: async (item, _signal, onDispatchStart) => {
        onDispatchStart();
        ranTurns.push(item.idempotencyKey);
      },
      appendFailureNotice: async () => {},
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      pollMs: 60_000,
    });

    try {
      // Enqueue agent-1 before service.start() so FIFO processOne claims it into inFlightTurns and enters its
      // pre-runTurn trySteer wait.
      const agent1 = store.enqueue({
        sessionKey: SESSION_KEY,
        idempotencyKey: "agent-1",
        input: {
          kind: "user",
          text: "Agent 1",
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
        },
        steerMode: "interrupt",
      });
      service.start();
      await vi.waitFor(() => expect(expireAgent1).toBeDefined());

      // Deliver agent-2 while agent-1 is still in its pre-runTurn wait: processInterrupt arms agent-2 beside it.
      const agent2 = service.deliver({
        sessionKey: SESSION_KEY,
        idempotencyKey: "agent-2",
        input: {
          kind: "user",
          text: "Agent 2",
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
        },
        steerMode: "interrupt",
      });
      await vi.waitFor(() => expect(agent2Armed).toBe(true));

      service.enqueueComposerMessage({
        delivery: {
          sessionKey: SESSION_KEY,
          idempotencyKey: "op-first",
          input: { kind: "user", text: "Operator first" },
          steerMode: "defer",
        },
        displayText: "Operator first",
        steerMode: "defer",
        steerProvenance: OPERATOR,
        operatorConnection: true,
        composerAuthor: EDITOR,
      });

      // Withdraw agent-1 before it reaches runTurn, then expire its pre-runTurn steer wait so processOne hits
      // the pre-runTurn withdrawal return path.
      expect(service.withdrawWaitingTurnForOperator(SESSION_KEY)).toBe(true);
      expireAgent1?.();

      await vi.waitFor(() => expect(ranTurns).toEqual(["op-first", "agent-1", "agent-2"]));
      await service.waitForIdle();

      expect(releasedArmed).toContain("agent-2");
      expect(store.get(agent1.deliveryId)).toBeUndefined();
      expect(store.get(agent2.deliveryId)).toBeUndefined();
    } finally {
      service.stop();
      db.close();
    }
  });
});
