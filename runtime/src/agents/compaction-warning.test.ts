import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { appendSystemEntryToSessionManager } from "../gateway/system-entry.js";
import { estimateCompactionImmutablePromptTokens, type CompactionBoundaries } from "./compaction-boundaries.js";
import { appendCompactionStatusToLiveSession, readLatestCompletedCompactionMarker } from "./compaction-status.js";
import {
  buildCompactionWarningGeneration,
  buildCompactionWarningText,
  createCompactionWarningMonitor,
  emitCompactionWarning,
  resolveCompactionWarningRuntimeState,
} from "./compaction-warning.js";
import { createStubSessionHarness } from "./pi-embedded-subscribe.e2e-harness.js";
import { subscribeEmbeddedPiSession } from "./pi-embedded-subscribe.js";

const boundaries: CompactionBoundaries = {
  contextWindowTokens: 200_000,
  warningBoundaryTokens: 170_000,
  compactionTriggerTokens: 180_000,
  reasons: [],
};

type PassiveEntry = { idempotencyKey: string; type: string; text: string; data?: Record<string, unknown> };

/**
 * The passive delivery the warning uses, faked: whether it was steered into a
 * running turn or appended with no turn, and what each carried. Nothing here
 * can start a turn, which is the point.
 */
function passiveDeps(options: { marker?: string; steerTakes?: boolean } = {}) {
  const steered: PassiveEntry[] = [];
  const appended: PassiveEntry[] = [];
  const deps = {
    resolveSessionId: (sessionKey: string) => ({ sessionId: "session-1", canonicalKey: sessionKey }),
    readMarker: () => options.marker ?? "none",
    steer: vi.fn((_sessionId: string, entry: PassiveEntry) => {
      steered.push(entry);
      return options.steerTakes ?? true;
    }),
    append: vi.fn(async (entry: PassiveEntry, opts?: { beforeTranscriptWrite?: () => void }) => {
      try {
        opts?.beforeTranscriptWrite?.();
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
      appended.push(entry);
      return { ok: true as const };
    }),
  };
  return { deps: deps as never, steered, appended, steer: deps.steer, append: deps.append };
}

const WARNING_AT = {
  sessionKey: "agent:main:chat",
  sessionFile: "/state/session.jsonl",
  compactionMarker: "none",
  provider: "test",
  model: "model-a",
} as const;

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

describe("buildCompactionWarningText", () => {
  it("asks for quick housekeeping as its own paragraph after the opening one", () => {
    const text = buildCompactionWarningText({ projectedTokens: 171_500, boundaries, remainingTokens: 8_500 });
    expect(text.split("\n\n")[1]).toBe(
      "Compaction is coming, so this is a good moment for quick housekeeping: save what you've learnt, trim your notes and lists, and drop the pins, skills and tools you no longer need.",
    );
  });
});

describe("emitCompactionWarning", () => {
  // The emitter loads its passive delivery lazily; load it once here, so a
  // busy runner's first import is not counted against each wait below.
  beforeAll(async () => {
    await import("./session-input/passive-entry.runtime.js");
  }, 60_000);

  it("joins a running turn as a hidden typed entry when another model call follows, and starts nothing", async () => {
    const passive = passiveDeps();

    emitCompactionWarning({
      ...WARNING_AT,
      generation: "op-1:test/model-a",
      compactionMarker: "op-1",
      projectedTokens: 171_500,
      boundaries,
      callFollows: true,
      deps: passive.deps,
    });
    await vi.waitFor(() => expect(passive.steered).toHaveLength(1), { timeout: 10_000 });

    expect(passive.append).not.toHaveBeenCalled();
    expect(passive.steered[0]).toEqual({
      type: "compaction-warning",
      // The same figures a context notice shows, of the point where
      // compaction starts (180k here, below the 200k window); no tool named.
      text: `[Pre-compaction notice]
Automatic context compaction is near: your context is 95% full, about 171,500 of 180,000 tokens, the point set for automatic compaction (the model's window is 200,000), and about 8,500 remain before the platform compacts it. It cannot be deferred or cancelled.

Compaction is coming, so this is a good moment for quick housekeeping: save what you've learnt, trim your notes and lists, and drop the pins, skills and tools you no longer need.

If work is active, continue it and leave it in a state that can be resumed from a checkpoint before the trigger is reached. If no work is active, do not start or repeat work solely because of this notice.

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
      idempotencyKey: "compaction-warning:agent:main:chat:op-1:test/model-a",
    });
  });

  it("is recorded with no turn when crossed on a turn's last reply, never steered into the ending run", async () => {
    const passive = passiveDeps();

    emitCompactionWarning({
      ...WARNING_AT,
      generation: "none:test/model-a",
      projectedTokens: 171_000,
      boundaries,
      callFollows: false,
      deps: passive.deps,
    });
    await vi.waitFor(() => expect(passive.appended).toHaveLength(1), { timeout: 10_000 });

    // A steer after the last reply would make the run call the model again: a turn by another name.
    expect(passive.steer).not.toHaveBeenCalled();
    expect(passive.appended[0]).toMatchObject({ type: "compaction-warning", rollupKey: "compaction:warning" });
  });

  it("is dropped when a compaction has replaced the context it describes", async () => {
    const passive = passiveDeps({ marker: "op-2" });

    emitCompactionWarning({
      ...WARNING_AT,
      generation: "op-1:test/model-a",
      compactionMarker: "op-1",
      projectedTokens: 171_000,
      boundaries,
      callFollows: false,
      deps: passive.deps,
    });
    await vi.waitFor(() => expect(passive.append).toHaveBeenCalledOnce(), { timeout: 10_000 });

    expect(passive.appended).toEqual([]);
  });

  it("never throws when delivery is unavailable outside the gateway process", async () => {
    const logWarn = vi.fn();
    const passive = passiveDeps();
    passive.append.mockImplementationOnce(async () => {
      throw new Error("gateway binding unavailable");
    });
    expect(() =>
      emitCompactionWarning({
        ...WARNING_AT,
        generation: "none:test/model-a",
        projectedTokens: 170_000,
        boundaries,
        callFollows: false,
        deps: passive.deps,
        logWarn,
      }),
    ).not.toThrow();

    await vi.waitFor(
      () => {
        expect(logWarn).toHaveBeenCalledWith("compaction warning delivery failed: gateway binding unavailable");
      },
      { timeout: 10_000 },
    );
  });

  it("records the immutable prompt estimate for point-in-time boundary evidence", async () => {
    const passive = passiveDeps();
    emitCompactionWarning({
      ...WARNING_AT,
      generation: "none:test/model-a",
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
      callFollows: true,
      deps: passive.deps,
    });
    await vi.waitFor(() => expect(passive.steered).toHaveLength(1), { timeout: 10_000 });

    expect(passive.steered[0]?.data).toMatchObject({ estimatedImmutablePromptTokens: 25_000 });
  });

  it("appends pre-compaction triggered pins to the warning text and records only their ids in data", async () => {
    const passive = passiveDeps();
    emitCompactionWarning({
      ...WARNING_AT,
      generation: "op-2:test/model-a",
      compactionMarker: "op-2",
      projectedTokens: 171_500,
      boundaries,
      triggeredPins: [
        {
          id: "file:a1b2c3d4",
          kind: "file",
          value: "arc/checklist.md",
          triggers: ["pre-compaction"],
          by: { operator: true },
          at: 1,
        },
        {
          id: "text:e5f60718",
          kind: "text",
          value: "Flush journal before compacting.",
          triggers: ["pre-compaction"],
          by: { operator: true },
          at: 2,
        },
      ],
      callFollows: true,
      deps: passive.deps,
    });
    await vi.waitFor(() => expect(passive.steered).toHaveLength(1), { timeout: 10_000 });

    expect(passive.steered[0]?.text).toContain("Confirm these pinned directives before compaction");
    expect(passive.steered[0]?.text).toContain("- file:arc/checklist.md (id file:a1b2c3d4)");
    expect(passive.steered[0]?.text).toContain('- text:e5f60718: "Flush journal before compacting."');
    expect(passive.steered[0]?.data).toMatchObject({
      triggeredPins: ["file:a1b2c3d4", "text:e5f60718"],
    });
  });
});

describe("the warning is written only when a reply's own growth crosses its point", () => {
  function chatThatEndedAt(promptTokens: number) {
    const sessionManager = SessionManager.inMemory();
    appendAssistantPromptObservation({ sessionManager, provider: "test", model: "model-a", promptTokens });
    return sessionManager;
  }

  it("arms a chat that ended its last turn below the point, so this turn's growth past it warns once", () => {
    const state = resolveCompactionWarningRuntimeState({
      sessionManager: chatThatEndedAt(150_000),
      provider: "test",
      model: "model-a",
      boundaries,
    });
    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({ boundaries, onWarning, initialState: state.initialState });

    monitor.observeAssistantPromptTokens(171_000);
    monitor.observeAssistantPromptTokens(172_000);

    expect(state.initialState.armed).toBe(true);
    expect(onWarning).toHaveBeenCalledOnce();
  });

  it("writes nothing for a chat its point moved under: a trigger lowered with no reply growing past it", () => {
    // The chat ended at 175k; its trigger was then lowered, so the point (170k) sits under it.
    const state = resolveCompactionWarningRuntimeState({
      sessionManager: chatThatEndedAt(175_000),
      provider: "test",
      model: "model-a",
      boundaries,
    });
    const onWarning = vi.fn();
    const monitor = createCompactionWarningMonitor({ boundaries, onWarning, initialState: state.initialState });

    monitor.observeEstimatedContextChars(176_000 * 4);
    monitor.observeAssistantPromptTokens(176_500);

    expect(state.initialState).toMatchObject({ armed: false, emitted: false });
    expect(onWarning).not.toHaveBeenCalled();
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
    expect(onAssistantPromptTokens).toHaveBeenCalledWith(125, { callFollows: false });
  });
});

describe("compaction warning generations", () => {
  it("re-arms on a model change but keeps the same key for a same-model retry", async () => {
    const passive = passiveDeps();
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
        ...WARNING_AT,
        generation,
        model,
        projectedTokens: 171_000,
        boundaries,
        callFollows: true,
        deps: passive.deps,
      });
    }
    await vi.waitFor(() => expect(passive.steered).toHaveLength(3), { timeout: 10_000 });

    const keys = passive.steered.map((entry) => entry.idempotencyKey);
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
