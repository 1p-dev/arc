import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { appendSystemEntryToSessionManager } from "../gateway/system-entry.js";
import type { CompactionBoundaries } from "./compaction-boundaries.js";
import {
  appendCompactionStatusToLiveSession,
  readLatestCompletedCompactionMarker,
} from "./compaction-status.js";
import {
  buildCompactionWarningGeneration,
  createCompactionWarningMonitor,
  emitCompactionWarning,
  resolveCompactionWarningRuntimeState,
} from "./compaction-warning.js";
import { SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE } from "./pi-embedded-runner/run/input-system-entry.js";
import { runInputSystemEntryTurn } from "./pi-embedded-runner/run/input-system-entry.js";
import { createStubSessionHarness } from "./pi-embedded-subscribe.e2e-harness.js";
import { subscribeEmbeddedPiSession } from "./pi-embedded-subscribe.js";
import { type DeliverSessionInputParams, toInputSystemEntry } from "./session-input/types.js";

const boundaries: CompactionBoundaries = {
  contextWindowTokens: 200_000,
  warningBoundaryTokens: 170_000,
  compactionTriggerTokens: 180_000,
  reasons: [],
};

function queuedResult(_params: DeliverSessionInputParams) {
  return Promise.resolve({ deliveryId: "delivery-1", status: "queued" as const });
}

async function waitForMicrotasks() {
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  await new Promise<void>((resolve) => queueMicrotask(resolve));
}

function appendAssistantPromptObservation(params: {
  sessionManager: SessionManager;
  provider: string;
  model: string;
  promptTokens: number;
}) {
  params.sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    api: "openai-completions",
    provider: params.provider,
    model: params.model,
    stopReason: "stop",
    timestamp: Date.now(),
    usage: {
      input: params.promptTokens, // secret-scan-ok -- token count
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: params.promptTokens + 1, // secret-scan-ok -- token count
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  } as AssistantMessage);
}

function createIdleSession(messages: unknown[] = []) {
  const appended: unknown[] = [];
  const state = {
    get messages() {
      return messages;
    },
    set messages(nextMessages: unknown[]) {
      appended.push(nextMessages.at(-1));
      messages.splice(0, messages.length, ...nextMessages);
    },
  };
  const session = {
    agent: {
      state,
      continue: vi.fn(async () => undefined),
    },
    waitForRetry: vi.fn(async () => undefined),
  } as unknown as AgentSession;
  return { session, appended };
}

describe("emitCompactionWarning", () => {
  it("delivers the exact hidden typed interrupt shape", async () => {
    const deliver = vi.fn(queuedResult);

    emitCompactionWarning({
      sessionKey: "agent:main:chat",
      generation: "op-1:test/model-a",
      provider: "test",
      model: "model-a",
      projectedTokens: 171_500,
      boundaries,
      deliver,
    });
    await waitForMicrotasks();

    expect(deliver).toHaveBeenCalledWith({
      sessionKey: "agent:main:chat",
      idempotencyKey: "compaction-warning:agent:main:chat:op-1:test/model-a",
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "compaction-warning",
        text: `[Pre-compaction notice]
Automatic context compaction is approaching. About 8500 input tokens remain before the platform-managed trigger.

If work is active, continue it and leave it in a state that can be resumed from a checkpoint before the trigger is reached. If no work is active, do not start or repeat work solely because of this notice.

Tell the user only if compaction may interrupt a sensitive operation, requires their choice, or risks losing content that must remain exact. Do not announce routine compaction.

The platform controls compaction. Do not attempt to start, defer or cancel it.`,
        severity: "warn",
        rollupKey: "compaction:warning",
        modelContextLimit: 1,
        data: {
          projectedTokens: 171_500,
          contextWindowTokens: 200_000,
          warningBoundaryTokens: 170_000,
          compactionTriggerTokens: 180_000,
          remainingTokens: 8_500,
          model: "test/model-a",
          mechanism: "local",
          generation: "op-1:test/model-a",
        },
      },
    });
  });

  it("never throws when delivery is unavailable outside the gateway process", async () => {
    const logWarn = vi.fn();
    expect(() =>
      emitCompactionWarning({
        sessionKey: "agent:main:chat",
        generation: "none:test/model-a",
        provider: "test",
        model: "model-a",
        projectedTokens: 170_000,
        boundaries,
        deliver: vi.fn(async () => {
          throw new Error("gateway binding unavailable");
        }),
        logWarn,
      }),
    ).not.toThrow();

    await vi.waitFor(() => {
      expect(logWarn).toHaveBeenCalledWith(
        "compaction warning delivery failed: gateway binding unavailable",
      );
    });
  });

  it("keeps an idle warning turn tool-free only in the model copy", async () => {
    const deliver = vi.fn(queuedResult);
    emitCompactionWarning({
      sessionKey: "agent:main:chat",
      generation: "none:test/model-a",
      provider: "test",
      model: "model-a",
      projectedTokens: 170_000,
      boundaries,
      deliver,
    });
    await waitForMicrotasks();
    const delivered = deliver.mock.calls[0]?.[0];
    expect(delivered?.input.kind).toBe("system");
    if (!delivered || delivered.input.kind !== "system") {
      throw new Error("warning was not delivered as a system input");
    }

    const sessionManager = SessionManager.inMemory();
    const { session, appended } = createIdleSession();
    await runInputSystemEntryTurn({
      session,
      sessionManager,
      input: toInputSystemEntry(delivered.input, delivered.idempotencyKey),
      disableTools: true,
    });

    const canonical = sessionManager.getEntries().at(-1);
    expect(canonical).toMatchObject({
      type: "message",
      message: {
        openclawSystem: { type: "compaction-warning" },
      },
    });
    expect(JSON.stringify(canonical)).not.toContain(SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE);
    expect(JSON.stringify(appended.at(-1))).toContain(SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE);
  });
});

describe("createCompactionWarningMonitor", () => {
  it("emits once per generation while retaining internal hysteresis state", () => {
    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({ boundaries, onWarning });

    monitor.observeEstimatedContextChars(169_000 * 4);
    monitor.observeEstimatedContextChars(171_000 * 4);
    monitor.observeEstimatedContextChars(160_000 * 4);
    expect(monitor.snapshot()).toMatchObject({ armed: false, aboveBoundary: false, emitted: true });
    monitor.observeEstimatedContextChars(159_999 * 4);
    expect(monitor.snapshot()).toMatchObject({ armed: true, emitted: true });
    monitor.observeEstimatedContextChars(171_000 * 4);

    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning).toHaveBeenCalledWith(171_000);
  });

  it("combines authoritative prompt usage with later cached character deltas", () => {
    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({
      boundaries: { ...boundaries, warningBoundaryTokens: 119_000 },
      onWarning,
    });

    monitor.observeEstimatedContextChars(400_000);
    monitor.observeAssistantPromptTokens(110_000);
    expect(monitor.observeEstimatedContextChars(440_000)).toBe(120_000);
    expect(onWarning).toHaveBeenCalledWith(120_000);
  });

  it("records a suppressed crossing without emitting", () => {
    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({
      boundaries: { ...boundaries, suppression: "openai_server" },
      onWarning,
    });

    monitor.observeAssistantPromptTokens(171_000);

    expect(onWarning).not.toHaveBeenCalled();
    expect(monitor.snapshot()).toMatchObject({ suppressed: true, aboveBoundary: true });
  });

  it("waits for the hysteresis re-arm band after a same-model compaction", () => {
    const sessionManager = SessionManager.inMemory();
    appendSystemEntryToSessionManager({
      sessionManager,
      type: "compaction-warning",
      text: "warning",
      data: {
        generation: "none:test/model-a",
        model: "test/model-a",
      },
    });
    appendCompactionStatusToLiveSession({
      sessionManager,
      operationId: "op-1",
      state: "completed",
    });
    const { initialState } = resolveCompactionWarningRuntimeState({
      sessionManager,
      provider: "test",
      model: "model-a",
      boundaries,
    });
    expect(initialState).toEqual({
      armed: false,
      emitted: false,
      authoritativeRearmPending: true,
    });

    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({ boundaries, initialState, onWarning });
    monitor.observeEstimatedContextChars(1_000 * 4);
    expect(monitor.snapshot()).toMatchObject({
      armed: false,
      authoritativeRearmPending: true,
    });
    monitor.observeAssistantPromptTokens(171_000);
    expect(onWarning).not.toHaveBeenCalled();
    expect(monitor.snapshot()).toMatchObject({
      armed: false,
      aboveBoundary: true,
      authoritativeRearmPending: false,
    });

    monitor.observeAssistantPromptTokens(160_000);
    monitor.observeAssistantPromptTokens(171_000);
    expect(onWarning).not.toHaveBeenCalled();
    monitor.observeAssistantPromptTokens(159_999);
    monitor.observeAssistantPromptTokens(171_000);
    expect(onWarning).toHaveBeenCalledOnce();
    expect(onWarning).toHaveBeenCalledWith(171_000);
  });
});

describe("compaction warning monitor seams", () => {
  it("projects input and cache usage at message_end", () => {
    const { session, emit } = createStubSessionHarness();
    const onAssistantPromptTokens = vi.fn();
    subscribeEmbeddedPiSession({
      session,
      runId: "run-warning",
      onAssistantPromptTokens,
    });
    const assistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      usage: {
        input: 100,
        output: 10,
        cacheRead: 20,
        cacheWrite: 5,
        totalTokens: 135,
      },
    } as AssistantMessage;

    emit({ type: "message_end", message: assistantMessage });

    expect(onAssistantPromptTokens).toHaveBeenCalledOnce();
    expect(onAssistantPromptTokens).toHaveBeenCalledWith(125);
  });
});

describe("compaction warning generations", () => {
  it("re-arms on a model change but keeps the same key for a same-model retry", async () => {
    const deliver = vi.fn(queuedResult);
    const generationA = buildCompactionWarningGeneration({
      compactionMarker: "op-1",
      provider: "test",
      model: "model-a",
    });
    const sameModelRetry = buildCompactionWarningGeneration({
      compactionMarker: "op-1",
      provider: "test",
      model: "model-a",
    });
    const changedModel = buildCompactionWarningGeneration({
      compactionMarker: "op-1",
      provider: "test",
      model: "model-b",
    });

    for (const [generation, model] of [
      [generationA, "model-a"],
      [sameModelRetry, "model-a"],
      [changedModel, "model-b"],
    ] as const) {
      emitCompactionWarning({
        sessionKey: "agent:main:chat",
        generation,
        provider: "test",
        model,
        projectedTokens: 171_000,
        boundaries,
        deliver,
      });
    }
    await waitForMicrotasks();

    const keys = deliver.mock.calls.map((call) => call[0].idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("reads the latest completed operation from the live manager and transcript tail", () => {
    const sessionManager = SessionManager.inMemory();
    appendCompactionStatusToLiveSession({
      sessionManager,
      operationId: "op-old",
      state: "completed",
    });
    appendCompactionStatusToLiveSession({
      sessionManager,
      operationId: "op-running",
      state: "running",
    });
    appendCompactionStatusToLiveSession({
      sessionManager,
      operationId: "op-new",
      state: "completed",
    });

    expect(readLatestCompletedCompactionMarker({ sessionManager })).toBe("op-new");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-warning-"));
    const transcriptPath = path.join(dir, "session.jsonl");
    try {
      const completed = sessionManager.getEntries().at(-1);
      fs.writeFileSync(
        transcriptPath,
        `${"x".repeat(1024 * 1024 + 64)}\n${JSON.stringify(completed)}\n`,
        "utf8",
      );
      expect(readLatestCompletedCompactionMarker({ transcriptPath })).toBe("op-new");
      expect(readLatestCompletedCompactionMarker({})).toBe("none");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps retries emitted and re-arms immediately after a model change", () => {
    const sessionManager = SessionManager.inMemory();
    appendCompactionStatusToLiveSession({
      sessionManager,
      operationId: "op-1",
      state: "completed",
    });
    appendSystemEntryToSessionManager({
      sessionManager,
      type: "compaction-warning",
      text: "warning",
      data: {
        generation: "op-1:test/model-a",
        model: "test/model-a",
      },
    });

    expect(
      resolveCompactionWarningRuntimeState({
        sessionManager,
        provider: "test",
        model: "model-a",
        boundaries,
      }).initialState,
    ).toEqual({ armed: false, emitted: true, authoritativeRearmPending: false });
    appendAssistantPromptObservation({
      sessionManager,
      provider: "test",
      model: "model-b",
      promptTokens: 100_000,
    });
    expect(
      resolveCompactionWarningRuntimeState({
        sessionManager,
        provider: "test",
        model: "model-a",
        boundaries,
      }).initialState,
    ).toEqual({ armed: true, emitted: false, authoritativeRearmPending: false });
  });

  it("restores a durable low-water re-arm in a later attempt", () => {
    const sessionManager = SessionManager.inMemory();
    appendSystemEntryToSessionManager({
      sessionManager,
      type: "compaction-warning",
      text: "warning",
      data: {
        generation: "none:test/model-a",
        model: "test/model-a",
      },
    });
    appendCompactionStatusToLiveSession({
      sessionManager,
      operationId: "op-1",
      state: "completed",
    });
    appendAssistantPromptObservation({
      sessionManager,
      provider: "test",
      model: "model-a",
      promptTokens: 159_999,
    });

    const { initialState } = resolveCompactionWarningRuntimeState({
      sessionManager,
      provider: "test",
      model: "model-a",
      boundaries,
    });
    expect(initialState).toEqual({
      armed: true,
      emitted: false,
      authoritativeRearmPending: false,
    });

    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({ boundaries, initialState, onWarning });
    monitor.observeAssistantPromptTokens(171_000);
    expect(onWarning).toHaveBeenCalledOnce();
  });

  it("does not create a new generation for non-completed compaction states", () => {
    for (const state of ["running", "failed", "skipped", "cancelled"] as const) {
      const sessionManager = SessionManager.inMemory();
      appendSystemEntryToSessionManager({
        sessionManager,
        type: "compaction-warning",
        text: "warning",
        data: {
          generation: "none:test/model-a",
          model: "test/model-a",
        },
      });
      appendCompactionStatusToLiveSession({
        sessionManager,
        operationId: `op-${state}`,
        state,
      });

      expect(
        resolveCompactionWarningRuntimeState({
          sessionManager,
          provider: "test",
          model: "model-a",
          boundaries,
        }),
      ).toMatchObject({
        compactionMarker: "none",
        generation: "none:test/model-a",
        initialState: { armed: false, emitted: true },
      });
    }
  });
});
