import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it, vi } from "vitest";
import { appendSystemEntryToSessionManager } from "../gateway/system-entry.js";
import { estimateCompactionImmutablePromptTokens, type CompactionBoundaries } from "./compaction-boundaries.js";
import { appendCompactionStatusToLiveSession, readLatestCompletedCompactionMarker } from "./compaction-status.js";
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
      hasQueuedMessages: () => false,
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
        // Since 2026-11-10 the agent may compact itself: the text offers that
        // and shows the same figures a context notice does.
        text: `[Pre-compaction notice]
Automatic context compaction is near: your context is 85% full, about 171,500 of 200,000 tokens, and about 8,500 remain before the platform compacts it.

If work is active, continue it and leave it in a state that can be resumed from a checkpoint: save whatever must outlive the summary, and pin a short note of where you are if you need one. If this is a good place to pause, you can compact now with \`oc_subagents\` action \`compact\` instead of waiting. The automatic compaction cannot be deferred or cancelled. If no work is active, do not start or repeat work solely because of this notice.

Tell the user only if compaction may interrupt a sensitive operation, requires their choice, or risks losing content that must remain exact. Do not announce routine compaction.`,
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
      expect(logWarn).toHaveBeenCalledWith("compaction warning delivery failed: gateway binding unavailable");
    });
  });

  it("records the immutable prompt estimate for point-in-time boundary evidence", async () => {
    const deliver = vi.fn(queuedResult);
    emitCompactionWarning({
      sessionKey: "agent:main:chat",
      generation: "none:test/model-a",
      provider: "test",
      model: "model-a",
      projectedTokens: 171_000,
      boundaries: {
        ...boundaries,
        diagnostics: {
          contextWindowTokens: 200_000,
          estimatedImmutablePromptTokens: 25_000,
          retainedHistoryTargetTokens: 20_000,
          checkpointAllowanceTokens: 10_000,
          replyHeadroomTokens: 1_000,
          minimumSavingsTokens: 1_000,
          compactionTriggerTokens: 180_000,
          reasons: ["compaction_trigger:model_relative_viability_floor"],
        },
      },
      deliver,
    });
    await waitForMicrotasks();

    expect(deliver.mock.calls[0]?.[0].input).toMatchObject({
      kind: "system",
      data: { estimatedImmutablePromptTokens: 25_000 },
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
        playerOneSystem: { type: "compaction-warning" },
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

  it("includes immutable prompt and tool pressure before authoritative usage exists", () => {
    const onWarning = vi.fn();
    const estimatedImmutablePromptTokens =
      /* secret-scan-ok -- token count */ estimateCompactionImmutablePromptTokens({
        systemPrompt: `base\n\nlate-hook:${"h".repeat(39_980)}`,
        tools: [
          {
            name: "lookup",
            description: `offered definition ${"d".repeat(39_920)}`,
            parameters: { type: "object", properties: {} },
          } as never,
        ],
      });
    const initialProjection = estimatedImmutablePromptTokens + 100_000;
    const monitor = createCompactionWarningMonitor({
      boundaries: {
        ...boundaries,
        warningBoundaryTokens: /* secret-scan-ok -- token count */ initialProjection,
      },
      estimatedImmutablePromptTokens,
      onWarning,
    });

    expect(estimatedImmutablePromptTokens).toBeGreaterThan(
      estimateCompactionImmutablePromptTokens({
        systemPrompt: `base\n\nlate-hook:${"h".repeat(39_980)}`,
        tools: [],
      }),
    );
    expect(monitor.observeEstimatedContextChars(400_000)).toBe(initialProjection);
    expect(onWarning).toHaveBeenCalledWith(initialProjection);

    monitor.observeAssistantPromptTokens(110_000);
    expect(monitor.observeEstimatedContextChars(440_000)).toBe(120_000);
  });

  it("adds newly offered immutable tools without changing the generation warning boundary", () => {
    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({
      boundaries: {
        ...boundaries,
        contextWindowTokens: 160_000,
        warningBoundaryTokens: 130_000,
        compactionTriggerTokens: 145_000,
      },
      estimatedImmutablePromptTokens: 10_000,
      onWarning,
    });

    expect(monitor.observeEstimatedContextChars(400_000, 10_000)).toBe(110_000);
    expect(monitor.observeAssistantPromptTokens(110_000)).toBe(110_000);
    expect(monitor.snapshot()).toMatchObject({
      estimatedImmutablePromptTokens: 10_000,
      observedImmutablePromptTokens: 10_000,
    });

    expect(monitor.observeEstimatedContextChars(440_000, 15_000)).toBe(125_000);
    expect(onWarning).not.toHaveBeenCalled();
    expect(monitor.snapshot()).toMatchObject({
      estimatedImmutablePromptTokens: 15_000,
      observedImmutablePromptTokens: 10_000,
    });

    expect(monitor.observeAssistantPromptTokens(125_000)).toBe(125_000);
    expect(monitor.observeEstimatedContextChars(480_000, 15_000)).toBe(135_000);
    expect(onWarning).toHaveBeenCalledOnce();
    expect(onWarning).toHaveBeenCalledWith(135_000);
  });

  it("uses refreshed managed boundaries after immutable tool growth", () => {
    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({
      boundaries: {
        ...boundaries,
        contextWindowTokens: 160_000,
        warningBoundaryTokens: 115_000,
        compactionTriggerTokens: 130_000,
      },
      estimatedImmutablePromptTokens: 10_000,
      onWarning,
    });

    expect(monitor.observeEstimatedContextChars(400_000, 10_000)).toBe(110_000);
    monitor.updateBoundaries({
      ...boundaries,
      contextWindowTokens: 160_000,
      warningBoundaryTokens: 118_000,
      compactionTriggerTokens: 132_000,
      diagnostics: {
        contextWindowTokens: 160_000,
        estimatedImmutablePromptTokens: 15_000,
        retainedHistoryTargetTokens: 20_000,
        checkpointAllowanceTokens: 10_000,
        replyHeadroomTokens: 1_000,
        minimumSavingsTokens: 1_000,
        compactionTriggerTokens: 132_000,
        reasons: ["compaction_trigger:model_relative_viability_floor"],
      },
      reasons: ["compaction_trigger:model_relative_viability_floor"],
    });

    expect(monitor.observeEstimatedContextChars(420_000, 15_000)).toBe(120_000);
    expect(onWarning).toHaveBeenCalledOnce();
    expect(onWarning).toHaveBeenCalledWith(120_000);
  });

  it("keeps one point-in-time warning when later tool growth raises the trigger", () => {
    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({
      boundaries: {
        ...boundaries,
        contextWindowTokens: 160_000,
        warningBoundaryTokens: 130_000,
        compactionTriggerTokens: 145_000,
      },
      estimatedImmutablePromptTokens: 10_000,
      onWarning,
    });

    expect(monitor.observeEstimatedContextChars(488_000, 10_000)).toBe(132_000);
    monitor.updateBoundaries({
      ...boundaries,
      contextWindowTokens: 160_000,
      warningBoundaryTokens: 136_000,
      compactionTriggerTokens: 150_000,
      diagnostics: {
        contextWindowTokens: 160_000,
        estimatedImmutablePromptTokens: 15_000,
        retainedHistoryTargetTokens: 20_000,
        checkpointAllowanceTokens: 10_000,
        replyHeadroomTokens: 1_000,
        minimumSavingsTokens: 1_000,
        compactionTriggerTokens: 150_000,
        reasons: ["compaction_trigger:model_relative_viability_floor"],
      },
      reasons: ["compaction_trigger:model_relative_viability_floor"],
    });
    expect(monitor.observeEstimatedContextChars(500_000, 15_000)).toBe(140_000);

    expect(onWarning).toHaveBeenCalledOnce();
    expect(onWarning).toHaveBeenCalledWith(132_000);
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

  it("suppresses warnings while preserving projection for an impossible-fit guard", () => {
    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({
      boundaries: {
        ...boundaries,
        warningBoundaryTokens: 5_000,
        compactionTriggerTokens: 15_000,
        impossibleFitReason: "base_prompt_exceeds_model_window",
      },
      estimatedImmutablePromptTokens: 15_000,
      onWarning,
    });

    expect(monitor.observeEstimatedContextChars(4_000)).toBe(16_000);
    expect(onWarning).not.toHaveBeenCalled();
    expect(monitor.snapshot()).toMatchObject({
      projectedTokens: 16_000,
      emitted: false,
      suppressed: true,
    });
  });

  it("suppresses a warning when same-turn tool growth becomes impossible to fit", () => {
    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({
      boundaries: {
        ...boundaries,
        contextWindowTokens: 160_000,
        warningBoundaryTokens: 130_000,
        compactionTriggerTokens: 145_000,
      },
      estimatedImmutablePromptTokens: 10_000,
      onWarning,
    });

    expect(monitor.observeEstimatedContextChars(400_000, 10_000)).toBe(110_000);
    expect(monitor.observeAssistantPromptTokens(110_000)).toBe(110_000);
    expect(monitor.observeEstimatedContextChars(440_000, 35_000, true)).toBe(145_000);
    expect(onWarning).not.toHaveBeenCalled();
    expect(monitor.snapshot()).toMatchObject({
      projectedTokens: 145_000,
      aboveBoundary: true,
      emitted: false,
      suppressed: true,
    });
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
      fs.writeFileSync(transcriptPath, `${"x".repeat(1024 * 1024 + 64)}\n${JSON.stringify(completed)}\n`, "utf8");
      expect(readLatestCompletedCompactionMarker({ transcriptPath })).toBe("op-new");
      expect(readLatestCompletedCompactionMarker({})).toBe("none");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("distinguishes a capacity-limited skip from compaction not being needed", () => {
    const sessionManager = SessionManager.inMemory();
    appendCompactionStatusToLiveSession({
      sessionManager,
      operationId: "op-capacity",
      state: "skipped",
      reason: "base_prompt_exceeds_model_window",
    });

    const entry = sessionManager.getEntries().at(-1);
    expect(entry?.type).toBe("message");
    if (entry?.type !== "message") {
      return;
    }
    const message = entry.message as {
      content: string;
      playerOneSystem?: { data?: Record<string, unknown> };
    };
    expect(message.content).toContain("cannot be compacted enough for this model");
    expect(message.content).not.toContain("was not needed");
    expect(message.playerOneSystem?.data).toMatchObject({
      state: "skipped",
      reason: "base_prompt_exceeds_model_window",
    });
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
