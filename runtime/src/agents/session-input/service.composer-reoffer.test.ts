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
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { enqueueCommandInLane, getQueueSize } from "../../process/command-queue.js";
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
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput, QueueSnapshot } from "./types.js";

/**
 * When an active reply ends without reading an operator's steered message (Stop,
 * failure, timeout, or normal end), the central interrupt helper re-offers the
 * operator's waiting messages in order once its worker releases them, so they
 * join the next running turn at its next step instead of waiting until that turn
 * finishes. Driven on real pi sessions and queue handles.
 */

const SESSION_KEY = "agent:main:webchat:composer-reoffer";
const SESSION_ID = "session-composer-reoffer";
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
  id: "reoffer-model",
  name: "Reoffer model",
  api: "openai-completions",
  provider: "reoffer-provider",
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

type ToolTurnSpec = {
  /** Number of tool calls before the final assistant text reply (default 1). */
  steps?: number;
  /** When true, the first model call streams without a tool call and ends with an error when released. */
  failFirstCall?: boolean;
  /** When true, the first model call hangs open as a text reply until released (no tool call). */
  holdFirstCall?: boolean;
};

function createControlledTurn(spec: ToolTurnSpec = {}) {
  const totalSteps = spec.steps ?? 1;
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

  let firstCallStarted!: () => void;
  let releaseFirstCall!: () => void;
  const firstCallOpen = new Promise<void>((resolve) => {
    firstCallStarted = resolve;
  });
  const firstCallCanEnd = new Promise<void>((resolve) => {
    releaseFirstCall = resolve;
  });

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
    if (calls.length === 1 && (spec.failFirstCall || spec.holdFirstCall)) {
      firstCallStarted();
      void firstCallCanEnd.then(() => {
        if (spec.failFirstCall) {
          const msg = assistant([], "error");
          stream.push({ type: "error", reason: "error", error: msg });
        } else {
          const msg = assistant([{ type: "text", text: "NATURAL_END" }], "stop");
          stream.push({ type: "done", reason: "stop", message: msg });
        }
        stream.end();
      });
      return stream;
    }
    const callIdx = calls.length;
    const message =
      callIdx <= totalSteps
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
    firstCallOpen,
    releaseFirstCall,
    waitStepStarted: (idx = 0) => {
      ensureStep(idx);
      return stepStarted[idx];
    },
    releaseStep: (idx = 0) => {
      ensureStep(idx);
      stepReleaseResolvers[idx]?.();
    },
    releaseAll: () => {
      releaseFirstCall();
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
  setLostReason: (reason: MidTurnSteerLostReason) => void;
  setSuppressDrainEvent: (suppress: boolean) => void;
};

let runCounter = 0;

function createRealReplyHarness(
  options: {
    onSnapshot?: (snapshot: QueueSnapshot) => void;
    nextTurnSpec?: () => ToolTurnSpec;
    hasPersisted?: (item: QueuedSessionInput) => boolean | Promise<boolean>;
    autoStart?: boolean;
  } = {},
) {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  const sessions: AgentSession[] = [];
  const runs: ActivePiRun[] = [];
  const laneRuns: Array<Promise<void>> = [];

  const startPiTurnInLane = (
    label: string,
    spec: ToolTurnSpec = {},
    promptText = `prompt:${label}`,
  ): Promise<ActivePiRun> => {
    let resolveStarted!: (run: ActivePiRun) => void;
    const started = new Promise<ActivePiRun>((resolve) => {
      resolveStarted = resolve;
    });
    const lanePromise = enqueueCommandInLane(resolveSessionLane(SESSION_KEY), async () => {
      const turn = createControlledTurn(spec);
      const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
      const sessionManager = SessionManager.inMemory(`reoffer-${label}-${++runCounter}`);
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
      const runId = `run-${label}-${runCounter}`;
      const handle = createEmbeddedRunQueueHandle({
        session,
        isCompacting: () => false,
        abort: () => {
          stopEmbeddedRun({ session, runAbortController, reason: new Error("aborted") });
        },
        origin: { provider: "webchat" },
        runAbortSignal: runAbortController.signal,
        runId,
      });
      const releaseOrigin = holdRunTurnOrigin(runId, { origin: "operator", passedOn: false }, SESSION_KEY);
      setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "main");
      let suppressDrainEvent = false;
      const unsubscribe = session.subscribe((event) => {
        if (event.type === "message_end" && !suppressDrainEvent) {
          const message = event.message;
          queueMicrotask(() => notifyMidTurnSteerDrained(message));
        }
      });
      let lostReason: MidTurnSteerLostReason | undefined;
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const activeRun: ActivePiRun = {
        label,
        session,
        turn,
        runAbortController,
        done,
        stop: (reason = "stopped") => stopEmbeddedRun({ session, runAbortController, reason: new Error(reason) }),
        setLostReason: (reason) => {
          lostReason = reason;
        },
        setSuppressDrainEvent: (suppress) => {
          suppressDrainEvent = suppress;
        },
      };
      runs.push(activeRun);
      resolveStarted(activeRun);
      try {
        await session.prompt(promptText);
      } catch {
        // Error or abort endings settle steers in teardown below.
      } finally {
        unsubscribe();
        releaseOrigin();
        clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
        flushPendingMidTurnSteersForSession(
          SESSION_ID,
          (ref) => session.messages.includes(ref as (typeof session.messages)[number]),
          lostReason ?? (runAbortController.signal.aborted ? "aborted" : "ended"),
        );
        resolveDone();
      }
    });
    laneRuns.push(lanePromise);
    return started;
  };

  const service = createSessionInputDeliveryService({
    store,
    hasPersisted: options.hasPersisted ?? (() => false),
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
    runTurn: async (item, _signal, onDispatchStart) => {
      const release = beginPendingSessionTurn(item.sessionKey);
      onDispatchStart();
      try {
        const promptText = item.payload.input.kind === "user" ? item.payload.input.text : item.idempotencyKey;
        const active = await startPiTurnInLane(
          item.idempotencyKey,
          options.nextTurnSpec?.() ?? { steps: 1 },
          promptText,
        );
        await active.done;
      } finally {
        release();
      }
    },
    appendFailureNotice: async () => {},
    onComposerQueueSnapshot: (snapshot) => {
      options.onSnapshot?.(snapshot);
    },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    pollMs: 60_000,
  });
  if (options.autoStart !== false) {
    service.start();
  }

  const settleStopQueue = (run: ActivePiRun) => {
    run.stop("stopped");
    const before = service.getComposerQueueSnapshot(SESSION_KEY);
    service.pauseComposerQueue({
      sessionKey: SESSION_KEY,
      pauseReason: before.pauseReason ?? "user",
      revertUnread: true,
      ...(before.paused ? {} : { unannounced: true }),
    });
    if (!before.paused) {
      service.resumeComposerQueue({ sessionKey: SESSION_KEY, keepFailed: true });
    }
  };

  return {
    db,
    store,
    service,
    sessions,
    runs,
    laneRuns,
    startPiTurnInLane,
    holdNonComposerRows: (until: number | null) =>
      db
        .prepare("UPDATE session_input_queue SET lease_owner = ?, lease_expires_at = ? WHERE composer_item = 0")
        .run(until === null ? null : "running-turn", until),
    operatorWrites: (key: string, text = key) =>
      service.enqueueComposerMessage({
        delivery: {
          sessionKey: SESSION_KEY,
          idempotencyKey: key,
          input: { kind: "user", text },
          steerMode: "interrupt",
        },
        displayText: text,
        steerMode: "interrupt",
        steerProvenance: OPERATOR,
        operatorConnection: true,
        composerAuthor: EDITOR,
      }),
    agentWrites: (key: string) =>
      service.deliver({
        sessionKey: SESSION_KEY,
        idempotencyKey: key,
        input: {
          kind: "user",
          text: key,
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
        },
        steerMode: "defer",
      }),
    /** Mirrors `settleComposerQueueOnStop` in `gateway/server-methods/chat.ts` while leaving the run unwinding. */
    stopReplyUnwinding: (run: ActivePiRun) => {
      settleStopQueue(run);
    },
    /** Mirrors `settleComposerQueueOnStop` in `gateway/server-methods/chat.ts`. */
    stopReply: (run: ActivePiRun) => {
      settleStopQueue(run);
      run.turn.releaseAll();
    },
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

const activeHarnesses: Array<ReturnType<typeof createRealReplyHarness>> = [];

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

describe("re-offering unread operator messages when a reply ends", () => {
  it("re-offers them in order into an already-queued agent turn after Stop", async () => {
    const harness = createRealReplyHarness();
    activeHarnesses.push(harness);

    const reply1 = await harness.startPiTurnInLane("reply-1", { steps: 1 });
    await reply1.turn.waitStepStarted(0);

    // An agent's message is already claimed by FIFO and waiting on the session lane.
    harness.agentWrites("agent-turn");
    await harness.service.drainNow();

    harness.operatorWrites("op-1", "FIRST_OPERATOR_MSG");
    harness.operatorWrites("op-2", "SECOND_OPERATOR_MSG");
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered", "steered"]);
    });

    // Stop empties reply-1's steering queue so pauseComposerQueue sees "stopping" and leaves them to reply-1.
    harness.stopReply(reply1);
    await reply1.done;

    // Agent's turn starts immediately from the session lane.
    await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
    const reply2 = harness.runs[1];
    expect(reply2.label).toBe("agent-turn");
    await reply2.turn.waitStepStarted(0);

    // Wait for both operator messages to be re-offered onto reply-2's steering queue before releasing its tool step.
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered", "steered"]);
    });

    reply2.turn.releaseStep(0);
    await reply2.done;
    await harness.service.waitForIdle();

    // Both joined reply-2 at its next step, in operator order, once each.
    const secondModelCall = reply2.turn.calls[1] ?? [];
    const firstIdx = secondModelCall.findIndex((msg) => msg.includes("FIRST_OPERATOR_MSG"));
    const secondIdx = secondModelCall.findIndex((msg) => msg.includes("SECOND_OPERATOR_MSG"));
    expect(firstIdx).toBeGreaterThan(-1);
    expect(secondIdx).toBeGreaterThan(firstIdx);
    expect(countOccurrences(reply2.turn.calls, "FIRST_OPERATOR_MSG")).toBe(1);
    expect(countOccurrences(reply2.turn.calls, "SECOND_OPERATOR_MSG")).toBe(1);
    expect(harness.runs).toHaveLength(2);
    expect(harness.store.countQueued()).toBe(0);
  });

  it.each(["failed", "timed_out", "ended"] as const)(
    "re-offers unread operator messages in order when the reply ends via %s",
    async (ending) => {
      const harness = createRealReplyHarness();
      activeHarnesses.push(harness);

      const reply1Spec: ToolTurnSpec =
        ending === "failed" ? { failFirstCall: true } : ending === "ended" ? { holdFirstCall: true } : { steps: 1 };
      const reply1 = await harness.startPiTurnInLane("reply-1", reply1Spec);
      if (ending === "timed_out") {
        await reply1.turn.waitStepStarted(0);
      } else {
        await reply1.turn.firstCallOpen;
      }

      harness.agentWrites("agent-turn");
      await harness.service.drainNow();

      harness.operatorWrites("op-1", "MSG_ALPHA");
      harness.operatorWrites("op-2", "MSG_BETA");
      await vi.waitFor(() => {
        const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
        expect(states).toEqual(["steered", "steered"]);
      });

      if (ending === "timed_out") {
        reply1.setLostReason("timed_out");
        reply1.stop("timed out");
        reply1.turn.releaseAll();
      } else if (ending === "failed") {
        reply1.setLostReason("ended");
        reply1.session.clearQueue();
        reply1.turn.releaseFirstCall();
      } else {
        reply1.setLostReason("ended");
        reply1.session.clearQueue();
        reply1.turn.releaseFirstCall();
      }
      await reply1.done;

      await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
      const reply2 = harness.runs[1];
      expect(reply2.label).toBe("agent-turn");
      await reply2.turn.waitStepStarted(0);

      await vi.waitFor(() => {
        const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
        expect(states).toEqual(["steered", "steered"]);
      });

      reply2.turn.releaseStep(0);
      await reply2.done;
      await harness.service.waitForIdle();

      const secondModelCall = reply2.turn.calls[1] ?? [];
      const firstIdx = secondModelCall.findIndex((msg) => msg.includes("MSG_ALPHA"));
      const secondIdx = secondModelCall.findIndex((msg) => msg.includes("MSG_BETA"));
      expect(firstIdx).toBeGreaterThan(-1);
      expect(secondIdx).toBeGreaterThan(firstIdx);
      expect(countOccurrences(reply2.turn.calls, "MSG_ALPHA")).toBe(1);
      expect(countOccurrences(reply2.turn.calls, "MSG_BETA")).toBe(1);
      expect(harness.runs).toHaveLength(2);
      expect(harness.store.countQueued()).toBe(0);
    },
  );

  it("never delivers a message twice when the ending reply already read it", async () => {
    const harness = createRealReplyHarness();
    activeHarnesses.push(harness);

    const reply1 = await harness.startPiTurnInLane("reply-1", { steps: 2 });
    await reply1.turn.waitStepStarted(0);

    harness.agentWrites("agent-turn");
    await harness.service.drainNow();

    // First message is steered and drained into reply-1 at step 0's seam (suppress the live event so teardown's
    // `wasDrained` check proves even a raced drain settles as read without re-offering).
    reply1.setSuppressDrainEvent(true);
    harness.operatorWrites("op-read", "ALREADY_READ_MSG");
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered"]);
    });

    reply1.turn.releaseStep(0);
    await reply1.turn.waitStepStarted(1);
    // Reply-1 has now read ALREADY_READ_MSG in its second model call.
    expect(countOccurrences(reply1.turn.calls, "ALREADY_READ_MSG")).toBe(1);

    // Second message arrives during step 1, then Stop cuts reply-1 before step 1 finishes.
    harness.operatorWrites("op-unread", "UNREAD_MSG");
    await vi.waitFor(() => {
      const items = harness.service.getComposerQueueSnapshot(SESSION_KEY).items;
      expect(items.find((item) => item.idempotencyKey === "op-unread")?.state).toBe("steered");
    });

    harness.stopReply(reply1);
    await reply1.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
    const reply2 = harness.runs[1];
    await reply2.turn.waitStepStarted(0);

    await vi.waitFor(() => {
      const items = harness.service.getComposerQueueSnapshot(SESSION_KEY).items;
      expect(items.map((item) => [item.idempotencyKey, item.state])).toEqual([["op-unread", "steered"]]);
    });

    reply2.turn.releaseStep(0);
    await reply2.done;
    await harness.service.waitForIdle();

    expect(countOccurrences(reply2.turn.calls, "ALREADY_READ_MSG")).toBe(0);
    expect(countOccurrences(reply2.turn.calls, "UNREAD_MSG")).toBe(1);
    expect(harness.store.countQueued()).toBe(0);
  });

  it("does not re-offer a message the operator removed before or right after Stop", async () => {
    let removeOnQueued = false;
    let removedResult:
      | ReturnType<ReturnType<typeof createRealReplyHarness>["service"]["removeComposerItem"]>
      | undefined;
    const harness = createRealReplyHarness({
      onSnapshot: (snapshot) => {
        if (
          removeOnQueued &&
          snapshot.items.some((item) => item.idempotencyKey === "op-remove-late" && item.state === "queued")
        ) {
          removeOnQueued = false;
          removedResult = harness.service.removeComposerItem({
            sessionKey: SESSION_KEY,
            idempotencyKey: "op-remove-late",
            editor: EDITOR,
          });
        }
      },
    });
    activeHarnesses.push(harness);

    const reply1 = await harness.startPiTurnInLane("reply-1", { steps: 1 });
    await reply1.turn.waitStepStarted(0);

    harness.agentWrites("agent-turn");
    await harness.service.drainNow();

    harness.operatorWrites("op-remove-early", "REMOVED_EARLY");
    harness.operatorWrites("op-remove-late", "REMOVED_LATE");
    harness.operatorWrites("op-keep", "KEPT_MSG");
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered", "steered", "steered"]);
    });

    // Remove the first while reply-1 is still running (withdrawn directly from pi's queue).
    const earlyRemoved = harness.service.removeComposerItem({
      sessionKey: SESSION_KEY,
      idempotencyKey: "op-remove-early",
      editor: EDITOR,
    });
    expect(earlyRemoved.cancelled).toBe(true);

    // Remove the second the moment reply-1's teardown returns it to the queue.
    removeOnQueued = true;
    harness.stopReply(reply1);
    await reply1.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
    const reply2 = harness.runs[1];
    await reply2.turn.waitStepStarted(0);

    await vi.waitFor(() => {
      const items = harness.service.getComposerQueueSnapshot(SESSION_KEY).items;
      expect(items.map((item) => [item.idempotencyKey, item.state])).toEqual([["op-keep", "steered"]]);
    });

    reply2.turn.releaseStep(0);
    await reply2.done;
    await harness.service.waitForIdle();

    expect(removedResult?.cancelled).toBe(true);
    expect(countOccurrences(reply2.turn.calls, "REMOVED_EARLY")).toBe(0);
    expect(countOccurrences(reply2.turn.calls, "REMOVED_LATE")).toBe(0);
    expect(countOccurrences(reply2.turn.calls, "KEPT_MSG")).toBe(1);
    expect(harness.store.countQueued()).toBe(0);
  });

  it("does not re-offer a message when the queue stays paused for an edit, and sends only the edited text on resume", async () => {
    const harness = createRealReplyHarness();
    activeHarnesses.push(harness);

    const reply1 = await harness.startPiTurnInLane("reply-1", { steps: 1 });
    await reply1.turn.waitStepStarted(0);

    harness.agentWrites("agent-turn");
    await harness.service.drainNow();

    harness.operatorWrites("op-edit", "ORIGINAL_TEXT");
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered"]);
    });

    // Operator pauses the queue before Stop, so Stop keeps it paused.
    harness.service.pauseComposerQueue({ sessionKey: SESSION_KEY, pauseReason: "user" });
    harness.stopReply(reply1);
    await reply1.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
    const reply2 = harness.runs[1];
    await reply2.turn.waitStepStarted(0);

    // Worker lets go without re-offering while paused, so the operator can edit the message.
    await vi.waitFor(() => {
      const edited = harness.service.editComposerItem({
        sessionKey: SESSION_KEY,
        idempotencyKey: "op-edit",
        text: "EDITED_TEXT",
        editor: EDITOR,
      });
      expect(edited.ok).toBe(true);
    });

    // Still paused: reply-2 finishes its step without receiving the original or edited text.
    reply2.turn.releaseStep(0);
    await reply2.done;
    expect(countOccurrences(reply2.turn.calls, "ORIGINAL_TEXT")).toBe(0);
    expect(countOccurrences(reply2.turn.calls, "EDITED_TEXT")).toBe(0);

    // Resuming later delivers only the edited text.
    harness.service.resumeComposerQueue({ sessionKey: SESSION_KEY });
    await vi.waitFor(() => expect(harness.runs).toHaveLength(3));
    const reply3 = harness.runs[2];
    reply3.turn.releaseAll();
    await reply3.done;
    await harness.service.waitForIdle();

    expect(countOccurrences(reply3.turn.calls, "ORIGINAL_TEXT")).toBe(0);
    expect(countOccurrences(reply3.turn.calls, "EDITED_TEXT")).toBe(1);
    expect(harness.store.countQueued()).toBe(0);
    expect(reply3.label).toBe("op-edit");
  });

  it.each(["ended", "timed_out"] as const)(
    "re-offers a FIFO-claimed operator message without spending attempts when a reply ends via %s",
    async (ending) => {
      const harness = createRealReplyHarness({ autoStart: false });
      activeHarnesses.push(harness);

      const enqueued = harness.store.enqueueComposerMessage({
        delivery: {
          sessionKey: SESSION_KEY,
          idempotencyKey: "op-fifo",
          input: { kind: "user", text: "FIFO_OPERATOR_MSG" },
          steerMode: "interrupt",
        },
        displayText: "FIFO_OPERATOR_MSG",
        steerMode: "interrupt",
        steerProvenance: OPERATOR,
        operatorConnection: true,
        composerAuthor: EDITOR,
      });

      const reply1Spec: ToolTurnSpec = ending === "ended" ? { holdFirstCall: true } : { steps: 1 };
      const reply1 = await harness.startPiTurnInLane("reply-1", reply1Spec);
      if (ending === "timed_out") {
        await reply1.turn.waitStepStarted(0);
      } else {
        await reply1.turn.firstCallOpen;
      }

      // Claimed by FIFO (`processOne`), not `processInterrupt`.
      harness.service.start();
      await harness.service.drainNow();
      await vi.waitFor(() => {
        const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
        expect(states).toEqual(["steered"]);
      });

      // Another turn is already queued on the session lane behind reply-1.
      const reply2Promise = harness.startPiTurnInLane("reply-2", { steps: 1 });

      if (ending === "timed_out") {
        reply1.setLostReason("timed_out");
        reply1.stop("timed out");
        reply1.turn.releaseAll();
      } else {
        reply1.setLostReason("ended");
        reply1.session.clearQueue();
        reply1.turn.releaseFirstCall();
      }
      await reply1.done;

      const reply2 = await reply2Promise;
      await reply2.turn.waitStepStarted(0);

      await vi.waitFor(() => {
        const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
        expect(states).toEqual(["steered"]);
      });
      expect(harness.store.get(enqueued.deliveryId)?.attempts).toBe(0);

      reply2.turn.releaseStep(0);
      await reply2.done;
      await harness.service.waitForIdle();

      expect(countOccurrences(reply2.turn.calls, "FIFO_OPERATOR_MSG")).toBe(1);
      expect(harness.store.countQueued()).toBe(0);
    },
  );

  it("allows snapshot-time removal of a FIFO-claimed operator message after Stop", async () => {
    let removeOnQueued = false;
    let removedResult:
      | ReturnType<ReturnType<typeof createRealReplyHarness>["service"]["removeComposerItem"]>
      | undefined;
    const harness = createRealReplyHarness({
      autoStart: false,
      onSnapshot: (snapshot) => {
        if (
          removeOnQueued &&
          snapshot.items.some((item) => item.idempotencyKey === "op-fifo-remove" && item.state === "queued")
        ) {
          removeOnQueued = false;
          removedResult = harness.service.removeComposerItem({
            sessionKey: SESSION_KEY,
            idempotencyKey: "op-fifo-remove",
            editor: EDITOR,
          });
        }
      },
    });
    activeHarnesses.push(harness);

    harness.store.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION_KEY,
        idempotencyKey: "op-fifo-remove",
        input: { kind: "user", text: "FIFO_REMOVED_MSG" },
        steerMode: "interrupt",
      },
      displayText: "FIFO_REMOVED_MSG",
      steerMode: "interrupt",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: EDITOR,
    });

    const reply1 = await harness.startPiTurnInLane("reply-1", { steps: 1 });
    await reply1.turn.waitStepStarted(0);

    harness.service.start();
    await harness.service.drainNow();
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered"]);
    });

    const reply2Promise = harness.startPiTurnInLane("reply-2", { steps: 1 });
    removeOnQueued = true;
    harness.stopReply(reply1);
    await reply1.done;

    const reply2 = await reply2Promise;
    await reply2.turn.waitStepStarted(0);
    await vi.waitFor(() => expect(removedResult?.cancelled).toBe(true));
    reply2.turn.releaseStep(0);
    await reply2.done;
    await harness.service.waitForIdle();

    expect(countOccurrences(reply2.turn.calls, "FIFO_REMOVED_MSG")).toBe(0);
    expect(harness.store.countQueued()).toBe(0);
  });

  it("preserves operator order when later messages arm while an earlier message is steered on a stopping reply", async () => {
    const harness = createRealReplyHarness();
    activeHarnesses.push(harness);

    const reply1 = await harness.startPiTurnInLane("reply-1", { steps: 1 });
    await reply1.turn.waitStepStarted(0);

    harness.agentWrites("agent-turn");
    await harness.service.drainNow();

    harness.operatorWrites("op-1", "FIRST_ORDER_MSG");
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered"]);
    });

    // Stop reply-1 without letting it finish unwinding yet: reply-1 is no longer streaming,
    // so op-2 arms on the busy lane while op-1 is still leased on reply-1.
    harness.stopReplyUnwinding(reply1);
    harness.operatorWrites("op-2", "SECOND_ORDER_MSG");
    harness.operatorWrites("op-3", "THIRD_ORDER_MSG");
    await vi.waitFor(() => {
      const items = harness.service.getComposerQueueSnapshot(SESSION_KEY).items;
      expect(items.find((item) => item.idempotencyKey === "op-2")?.state).toBe("delivering");
    });

    // Now reply-1 finishes tearing down unread and the queued agent turn starts.
    reply1.turn.releaseAll();
    await reply1.done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
    const reply2 = harness.runs[1];
    expect(reply2.label).toBe("agent-turn");
    await reply2.turn.waitStepStarted(0);

    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered", "steered", "steered"]);
    });

    reply2.turn.releaseStep(0);
    await reply2.done;
    await harness.service.waitForIdle();

    const secondModelCall = reply2.turn.calls[1] ?? [];
    const firstIdx = secondModelCall.findIndex((msg) => msg.includes("FIRST_ORDER_MSG"));
    const secondIdx = secondModelCall.findIndex((msg) => msg.includes("SECOND_ORDER_MSG"));
    const thirdIdx = secondModelCall.findIndex((msg) => msg.includes("THIRD_ORDER_MSG"));
    expect(firstIdx).toBeGreaterThan(-1);
    expect(secondIdx).toBeGreaterThan(firstIdx);
    expect(thirdIdx).toBeGreaterThan(secondIdx);
    expect(countOccurrences(reply2.turn.calls, "FIRST_ORDER_MSG")).toBe(1);
    expect(countOccurrences(reply2.turn.calls, "SECOND_ORDER_MSG")).toBe(1);
    expect(countOccurrences(reply2.turn.calls, "THIRD_ORDER_MSG")).toBe(1);
    expect(harness.store.countQueued()).toBe(0);
  });

  it.each(["interrupt", "fifo"] as const)(
    "holds an unleased agent message back across async persistence checks when re-offering a %s steer after Stop",
    async (workerKind) => {
      let gateCalls = 0;
      let releaseGate!: () => void;
      let markGateEntered!: () => void;
      const gateEntered = new Promise<void>((resolve) => {
        markGateEntered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let armGate = false;

      const harness = createRealReplyHarness({
        autoStart: workerKind === "interrupt",
        hasPersisted: async (item) => {
          if (armGate && item.idempotencyKey === "op-1") {
            gateCalls += 1;
            markGateEntered();
            await gate;
          }
          return false;
        },
      });
      activeHarnesses.push(harness);

      const reply1 = await harness.startPiTurnInLane("reply-1", { steps: 1 });
      await reply1.turn.waitStepStarted(0);

      harness.agentWrites("teammate-1");
      harness.holdNonComposerRows(Date.now() + 600_000);

      if (workerKind === "fifo") {
        harness.store.enqueueComposerMessage({
          delivery: {
            sessionKey: SESSION_KEY,
            idempotencyKey: "op-1",
            input: { kind: "user", text: "OPERATOR_FIRST_MSG" },
            steerMode: "interrupt",
          },
          displayText: "OPERATOR_FIRST_MSG",
          steerMode: "interrupt",
          steerProvenance: OPERATOR,
          operatorConnection: true,
          composerAuthor: EDITOR,
        });
        harness.service.start();
        await harness.service.drainNow();
      } else {
        harness.operatorWrites("op-1", "OPERATOR_FIRST_MSG");
      }

      await vi.waitFor(() => {
        const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
        expect(states).toEqual(["steered"]);
      });

      armGate = true;
      harness.holdNonComposerRows(null);
      harness.stopReply(reply1);
      await reply1.done;

      // The re-offered worker is paused inside async hasPersisted; drainNow must still hold teammate-1 back.
      await gateEntered;
      expect(gateCalls).toBe(1);
      await harness.service.drainNow();
      expect(harness.runs.map((run) => run.label)).toEqual(["reply-1"]);

      releaseGate();
      await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
      expect(harness.runs[1]?.label).toBe("op-1");
      harness.runs[1].turn.releaseAll();
      await harness.runs[1].done;

      await vi.waitFor(() => expect(harness.runs).toHaveLength(3));
      expect(harness.runs[2]?.label).toBe("teammate-1");
      harness.runs[2].turn.releaseAll();
      await harness.runs[2].done;
      await harness.service.waitForIdle();
    },
  );

  it("holds an unleased agent message back when the first operator message was read and the second re-offers", async () => {
    let releaseGate!: () => void;
    let markGateEntered!: () => void;
    const gateEntered = new Promise<void>((resolve) => {
      markGateEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let armGate = false;

    const harness = createRealReplyHarness({
      hasPersisted: async (item) => {
        if (armGate && item.idempotencyKey === "op-2") {
          markGateEntered();
          await gate;
        }
        return false;
      },
    });
    activeHarnesses.push(harness);

    const reply1 = await harness.startPiTurnInLane("reply-1", { steps: 2 });
    await reply1.turn.waitStepStarted(0);

    harness.agentWrites("teammate-1");
    harness.holdNonComposerRows(Date.now() + 600_000);

    // First message drains into reply-1 at step 0 (suppress live event so it settles at teardown via wasDrained).
    reply1.setSuppressDrainEvent(true);
    harness.operatorWrites("op-1", "READ_FIRST_MSG");
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered"]);
    });

    reply1.turn.releaseStep(0);
    await reply1.turn.waitStepStarted(1);

    // Second message is steered at step 1, unread when Stop hits.
    harness.operatorWrites("op-2", "UNREAD_SECOND_MSG");
    await vi.waitFor(() => {
      const items = harness.service.getComposerQueueSnapshot(SESSION_KEY).items;
      expect(items.find((item) => item.idempotencyKey === "op-2")?.state).toBe("steered");
    });

    armGate = true;
    harness.holdNonComposerRows(null);
    harness.stopReply(reply1);
    await reply1.done;

    // op-1 settled as read; op-2's replacement worker is inside async hasPersisted.
    // drainNow must still hold teammate-1 back while op-2 finishes re-offering.
    await gateEntered;
    await harness.service.drainNow();
    expect(harness.runs.map((run) => run.label)).toEqual(["reply-1"]);

    releaseGate();
    await vi.waitFor(() => expect(harness.runs).toHaveLength(2));
    expect(harness.runs[1]?.label).toBe("op-2");
    harness.runs[1].turn.releaseAll();
    await harness.runs[1].done;

    await vi.waitFor(() => expect(harness.runs).toHaveLength(3));
    expect(harness.runs[2]?.label).toBe("teammate-1");
    harness.runs[2].turn.releaseAll();
    await harness.runs[2].done;
    await harness.service.waitForIdle();
  });

  it("does not kick FIFO or expose empty in-flight state while a later worker is still leaving on a non-Stop loss", async () => {
    let releaseM2Gate!: () => void;
    let markM2Entered!: () => void;
    const m2Entered = new Promise<void>((resolve) => {
      markM2Entered = resolve;
    });
    const m2Gate = new Promise<void>((resolve) => {
      releaseM2Gate = resolve;
    });
    let gateM2 = true;

    const harness = createRealReplyHarness({
      hasPersisted: async (item) => {
        if (gateM2 && item.idempotencyKey === "op-2") {
          gateM2 = false;
          markM2Entered();
          await m2Gate;
        }
        return false;
      },
    });
    activeHarnesses.push(harness);

    const reply1 = await harness.startPiTurnInLane("reply-1", { holdFirstCall: true });
    await reply1.turn.firstCallOpen;

    const m1 = harness.operatorWrites("op-1", "FIRST_NONSTOP_MSG");
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered"]);
    });

    // Enqueue M2 while M1 is steered on reply-1; M2 pauses inside async hasPersisted (not yet dispatched).
    harness.operatorWrites("op-2", "SECOND_NONSTOP_MSG");
    await m2Entered;

    // Non-Stop loss: reply-1 ends normally without having drained M1.
    reply1.setLostReason("ended");
    reply1.session.clearQueue();
    reply1.turn.releaseFirstCall();
    await reply1.done;

    // Give any premature kick() / setImmediate plenty of ticks to run while M2 is still paused in hasPersisted.
    await new Promise((resolve) => setTimeout(resolve, 40));
    await harness.service.drainNow();

    // M1 must NOT have been claimed by FIFO or started a turn while M2 is still leaving.
    expect(harness.store.get(m1.deliveryId)?.leaseOwner ?? null).toBeNull();
    expect(harness.runs.map((run) => run.label)).toEqual(["reply-1"]);

    // Queue a fresh reply-2 so re-offered M1 and M2 can steer into it once M2 finishes leaving.
    const reply2 = await harness.startPiTurnInLane("reply-2", { steps: 1 });
    await reply2.turn.waitStepStarted(0);

    // Start waiting for idle while M2 is about to release: waitForIdle must NOT resolve early before re-offer runs.
    const idlePromise = harness.service.waitForIdle();
    let idleResolvedBeforeStep = false;
    void idlePromise.then(() => {
      idleResolvedBeforeStep = true;
    });

    releaseM2Gate();
    await vi.waitFor(() => {
      const states = harness.service.getComposerQueueSnapshot(SESSION_KEY).items.map((item) => item.state);
      expect(states).toEqual(["steered", "steered"]);
    });
    expect(idleResolvedBeforeStep).toBe(false);

    reply2.turn.releaseStep(0);
    await reply2.done;
    await idlePromise;

    const secondModelCall = reply2.turn.calls[1] ?? [];
    const firstIdx = secondModelCall.findIndex((msg) => msg.includes("FIRST_NONSTOP_MSG"));
    const secondIdx = secondModelCall.findIndex((msg) => msg.includes("SECOND_NONSTOP_MSG"));
    expect(firstIdx).toBeGreaterThan(-1);
    expect(secondIdx).toBeGreaterThan(firstIdx);
    expect(countOccurrences(reply2.turn.calls, "FIRST_NONSTOP_MSG")).toBe(1);
    expect(countOccurrences(reply2.turn.calls, "SECOND_NONSTOP_MSG")).toBe(1);
    expect(harness.store.countQueued()).toBe(0);
  });
});
