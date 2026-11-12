import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it, vi } from "vitest";
import {
  PlayerOneCompactionSafeSeamPause,
  createPlayerOneCompactionContinuationGate,
  createPlayerOneCompactionScheduler,
  pauseForPendingPlayerOneCompaction,
  type PlayerOneCompactionRequest,
} from "./compaction-scheduler.js";
import {
  capturePlayerOneCompactionSafeSeamSnapshot,
  removePlayerOneCompactionSafeSeamSyntheticTail,
  type PlayerOneCompactionSafeSeamSnapshot,
} from "./pi-embedded-runner/run/attempt.thread-helpers.js";

const boundaries = {
  contextWindowTokens: 128_000,
  warningBoundaryTokens: 90_000,
  compactionTriggerTokens: 108_000,
  reasons: [],
};

describe("createPlayerOneCompactionScheduler", () => {
  it("starts exactly one local operation at the Player One trigger", () => {
    const onTrigger = vi.fn();
    const scheduler = createPlayerOneCompactionScheduler({
      boundaries,
      thresholdEnabled: true,
      onTrigger,
    });

    expect(scheduler.observeProjectedInputTokens(107_999)).toBeUndefined();
    const request = scheduler.observeProjectedInputTokens(108_000);
    expect(request).toMatchObject({
      mechanism: "local_player_one",
      cause: "estimated_threshold",
      projectedInputTokens: 108_000,
    });
    const refreshedRequest = scheduler.observeProjectedInputTokens(120_000);
    expect(refreshedRequest).not.toBe(request);
    expect(refreshedRequest).toMatchObject({
      mechanism: "local_player_one",
      projectedInputTokens: 120_000,
    });
    expect(scheduler.getPendingRequest()).toBe(refreshedRequest);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it("refreshes pending diagnostics and clears a request made stale by tool growth", () => {
    const onTrigger = vi.fn();
    const scheduler = createPlayerOneCompactionScheduler({
      boundaries,
      thresholdEnabled: true,
      onTrigger,
    });
    const initialRequest = scheduler.observeProjectedInputTokens(110_000);
    const refreshedBoundaries = {
      ...boundaries,
      compactionTriggerTokens: 109_000,
      diagnostics: {
        contextWindowTokens: 128_000,
        estimatedImmutablePromptTokens: 20_000,
        retainedHistoryTargetTokens: 20_000,
        checkpointAllowanceTokens: 10_000,
        replyHeadroomTokens: 1_000,
        minimumSavingsTokens: 1_000,
        compactionTriggerTokens: 109_000,
        reasons: ["compaction_trigger:model_relative_viability_floor"],
      },
      reasons: ["compaction_trigger:model_relative_viability_floor"],
    };

    const refreshedRequest = scheduler.observeProjectedInputTokens(110_000, refreshedBoundaries);
    expect(refreshedRequest).not.toBe(initialRequest);
    expect(refreshedRequest?.boundaries.diagnostics).toMatchObject({
      estimatedImmutablePromptTokens: 20_000,
      compactionTriggerTokens: 109_000,
    });
    expect(onTrigger).toHaveBeenCalledTimes(1);

    const raisedBoundaries = {
      ...refreshedBoundaries,
      compactionTriggerTokens: 112_000,
      diagnostics: {
        ...refreshedBoundaries.diagnostics,
        estimatedImmutablePromptTokens: 23_000,
        compactionTriggerTokens: 112_000,
      },
    };
    expect(scheduler.observeProjectedInputTokens(110_000, raisedBoundaries)).toBeUndefined();
    expect(scheduler.getPendingRequest()).toBeUndefined();

    expect(scheduler.observeProjectedInputTokens(112_000, raisedBoundaries)).toMatchObject({
      projectedInputTokens: 112_000,
      boundaries: {
        diagnostics: {
          estimatedImmutablePromptTokens: 23_000,
          compactionTriggerTokens: 112_000,
        },
      },
    });
    expect(onTrigger).toHaveBeenCalledTimes(2);
  });

  it("does not trigger while OpenAI server compaction owns the boundary", () => {
    const scheduler = createPlayerOneCompactionScheduler({
      boundaries: { ...boundaries, suppression: "openai_server" },
      thresholdEnabled: true,
    });

    expect(scheduler.observeProjectedInputTokens(128_000)).toBeUndefined();
    expect(scheduler.requestImmediateCompaction("output_allowance_exhausted")).toBeUndefined();
  });

  it("does not trigger during an explicit one-attempt continuation bypass", () => {
    const scheduler = createPlayerOneCompactionScheduler({
      boundaries,
      enabled: false,
      thresholdEnabled: true,
    });

    expect(scheduler.observeProjectedInputTokens(128_000)).toBeUndefined();
    expect(() => pauseForPendingPlayerOneCompaction(scheduler)).not.toThrow();
  });

  it("does not observe estimated thresholds unless the policy is explicitly enabled", () => {
    const scheduler = createPlayerOneCompactionScheduler({ boundaries });

    expect(scheduler.observeProjectedInputTokens(128_000)).toBeUndefined();
    expect(scheduler.getPendingRequest()).toBeUndefined();
  });

  it("requests immediate compaction when provider output allowance is exhausted", () => {
    const onTrigger = vi.fn();
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, onTrigger });

    expect(scheduler.requestImmediateCompaction("output_allowance_exhausted")).toMatchObject({
      mechanism: "local_player_one",
      cause: "output_allowance_exhausted",
      boundaries,
    });
    expect(scheduler.observeProjectedInputTokens(0)).toMatchObject({
      cause: "output_allowance_exhausted",
    });
    expect(() => pauseForPendingPlayerOneCompaction(scheduler)).toThrowError(PlayerOneCompactionSafeSeamPause);
    expect(onTrigger).toHaveBeenCalledOnce();
  });

  it("holds an agent's own request until the next safe seam, whatever the size says, and never takes the floor's place", () => {
    const onTrigger = vi.fn();
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, onTrigger });

    expect(scheduler.requestImmediateCompaction("agent_requested")).toMatchObject({
      mechanism: "local_player_one",
      cause: "agent_requested",
      boundaries,
    });
    // A small context still compacts: the agent chose the place, not a threshold.
    expect(scheduler.observeProjectedInputTokens(1_000)).toMatchObject({ cause: "agent_requested" });
    // Asking twice before the seam is one compaction.
    expect(scheduler.requestImmediateCompaction("agent_requested")?.cause).toBe("agent_requested");
    expect(onTrigger).toHaveBeenCalledOnce();
    expect(() => pauseForPendingPlayerOneCompaction(scheduler)).toThrowError(PlayerOneCompactionSafeSeamPause);

    // Joining a pending output-floor compaction keeps the floor's cause.
    const floor = createPlayerOneCompactionScheduler({ boundaries });
    floor.requestImmediateCompaction("output_allowance_exhausted");
    expect(floor.requestImmediateCompaction("agent_requested")?.cause).toBe("output_allowance_exhausted");

    // Where Player One does not own compaction, the request is refused.
    const server = createPlayerOneCompactionScheduler({ boundaries: { ...boundaries, suppression: "openai_server" } });
    expect(server.requestImmediateCompaction("agent_requested")).toBeUndefined();
  });

  it("holds the operator's request to the next seam, and joins it to one already pending", () => {
    const onTrigger = vi.fn();
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, onTrigger });

    expect(scheduler.requestImmediateCompaction("user_requested")).toMatchObject({ cause: "user_requested" });
    expect(scheduler.observeProjectedInputTokens(1_000)).toMatchObject({ cause: "user_requested" });
    // "Compact now" while the agent's own request is pending is one compaction.
    expect(scheduler.requestImmediateCompaction("agent_requested")?.cause).toBe("user_requested");
    expect(onTrigger).toHaveBeenCalledOnce();

    const asked = createPlayerOneCompactionScheduler({ boundaries });
    asked.requestImmediateCompaction("agent_requested");
    expect(asked.requestImmediateCompaction("user_requested")?.cause).toBe("agent_requested");
  });

  it("resumes the turn the operator's compaction paused, whatever became of it", () => {
    const gate = createPlayerOneCompactionContinuationGate();
    expect(gate.resolvePausedCompaction({ ok: false, compacted: false, cause: "user_requested" })).toEqual({
      action: "resume_after_compaction",
    });
  });

  it("pauses before the next provider subcall after a post-call crossing", () => {
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, thresholdEnabled: true });

    // message_end is authoritative, but tools from that assistant message must
    // finish before compaction. The following pre-call transform is the safe seam.
    scheduler.observeProjectedInputTokens(108_000);

    expect(() => pauseForPendingPlayerOneCompaction(scheduler)).toThrowError(PlayerOneCompactionSafeSeamPause);
    expect(scheduler.getPendingRequest()).toMatchObject({
      mechanism: "local_player_one",
      cause: "estimated_threshold",
      projectedInputTokens: 108_000,
    });
  });

  it("keeps the pause request when Pi swallows the transform error and reports zero usage", async () => {
    const sessionDir = mkdtempSync(path.join(tmpdir(), "player-one-compaction-safe-seam-"));
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, thresholdEnabled: true });
    scheduler.observeProjectedInputTokens(108_000);

    const model = {
      api: "openai-completions",
      provider: "test",
      id: "test-model",
    } as Model<"openai-completions">;
    const streamFn = vi.fn(() => {
      throw new Error("the provider must not be called while compaction is pending");
    });
    let paused = false;
    let pausedRequest: PlayerOneCompactionRequest | undefined;
    let safeSeamSnapshot: PlayerOneCompactionSafeSeamSnapshot | undefined;
    let syntheticAssistant: AgentMessage | undefined;
    const sessionManager = SessionManager.create(process.cwd(), sessionDir);
    const agent = new Agent({
      initialState: { model, tools: [], messages: [] },
      transformContext: async (messages) => {
        pauseForPendingPlayerOneCompaction(scheduler, (pause) => {
          paused = true;
          pausedRequest = pause.request;
          safeSeamSnapshot = capturePlayerOneCompactionSafeSeamSnapshot({
            session: { agent },
            sessionManager,
          });
        });
        return messages;
      },
      streamFn,
    });
    agent.subscribe((event) => {
      if (event.type === "message_end") {
        sessionManager.appendMessage(event.message as Parameters<SessionManager["appendMessage"]>[0]);
        if (event.message.role === "assistant") {
          syntheticAssistant = event.message;
          scheduler.observeProjectedInputTokens(event.message.usage.input);
        }
      }
    });

    try {
      await expect(agent.prompt("continue")).resolves.toBeUndefined();

      expect(streamFn).not.toHaveBeenCalled();
      expect(paused).toBe(true);
      expect(syntheticAssistant).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "" }],
        stopReason: "error",
        errorMessage: "Player One compaction is pending at the next pre-call safe seam",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      });
      expect(scheduler.getPendingRequest()).toBeUndefined();
      expect(pausedRequest).toMatchObject({
        mechanism: "local_player_one",
        cause: "estimated_threshold",
        projectedInputTokens: 108_000,
        boundaries,
      });

      expect(
        removePlayerOneCompactionSafeSeamSyntheticTail({
          request: pausedRequest,
          snapshot: safeSeamSnapshot,
          session: { agent },
          sessionManager,
          api: model.api,
          provider: model.provider,
          model: model.id,
        }),
      ).toBe(true);
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "user" });
      expect(agent.state.errorMessage).toBeUndefined();
      expect(sessionManager.getLeafEntry()).toMatchObject({ type: "message" });

      const sessionFile = sessionManager.getSessionFile();
      expect(sessionFile).toBeTypeOf("string");
      const reopened = SessionManager.open(sessionFile!);
      expect(reopened.getLeafEntry()).toMatchObject({ type: "message" });
      expect(reopened.buildSessionContext().messages).toEqual([expect.objectContaining({ role: "user" })]);
      expect(
        reopened
          .getEntries()
          .filter((entry) => entry.type === "message")
          .map((entry) => entry.message),
      ).not.toContainEqual(syntheticAssistant);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it("does not remove a same-text assistant error with the wrong Pi shape", () => {
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, thresholdEnabled: true });
    const request = scheduler.observeProjectedInputTokens(108_000);
    const sessionManager = SessionManager.inMemory("unrelated-error");
    sessionManager.appendMessage({ role: "user", content: "continue", timestamp: 1 });
    const session = {
      agent: { state: { messages: sessionManager.buildSessionContext().messages } },
    };
    const snapshot = capturePlayerOneCompactionSafeSeamSnapshot({ session, sessionManager });
    sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "" }],
      stopReason: "error",
      errorMessage: "Player One compaction is pending at the next pre-call safe seam",
      api: "openai-completions",
      provider: "test",
      model: "test-model",
      usage: {
        input: 1,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: 2,
    });
    session.agent.state.messages = sessionManager.buildSessionContext().messages;
    const leafId = sessionManager.getLeafId();

    expect(
      removePlayerOneCompactionSafeSeamSyntheticTail({
        request,
        snapshot,
        session,
        sessionManager,
        api: "openai-completions",
        provider: "test",
        model: "test-model",
      }),
    ).toBe(false);
    expect(sessionManager.getLeafId()).toBe(leafId);
    expect(sessionManager.buildSessionContext().messages.at(-1)).toMatchObject({
      role: "assistant",
      errorMessage: "Player One compaction is pending at the next pre-call safe seam",
      usage: { input: 1 },
    });
  });

  it("removes the live Anthropic Pi empty-content safe-seam sentinel", () => {
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, thresholdEnabled: true });
    const request = scheduler.observeProjectedInputTokens(108_000);
    const sessionManager = SessionManager.inMemory("anthropic-safe-seam");
    sessionManager.appendMessage({ role: "user", content: "continue", timestamp: 1 });
    const session = {
      agent: { state: { messages: sessionManager.buildSessionContext().messages } },
    };
    const snapshot = capturePlayerOneCompactionSafeSeamSnapshot({ session, sessionManager });
    sessionManager.appendMessage({
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "Player One compaction is pending at the next pre-call safe seam",
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { total: 0 } as never,
      },
      timestamp: 2,
    });
    session.agent.state.messages = sessionManager.buildSessionContext().messages;

    expect(
      removePlayerOneCompactionSafeSeamSyntheticTail({
        request,
        snapshot,
        session,
        sessionManager,
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-haiku-4-5-20251001",
      }),
    ).toBe(true);
    expect(session.agent.state.messages).toEqual([expect.objectContaining({ role: "user", timestamp: 1 })]);
    expect(sessionManager.buildSessionContext().messages).toEqual([
      expect.objectContaining({ role: "user", timestamp: 1 }),
    ]);
  });

  it("continues through a pre-call seam while no compaction is pending", () => {
    const scheduler = createPlayerOneCompactionScheduler({ boundaries });

    expect(() => pauseForPendingPlayerOneCompaction(scheduler)).not.toThrow();
  });

  it("does not apply a threshold-only retry bypass to output exhaustion", () => {
    const gate = createPlayerOneCompactionContinuationGate();

    expect(
      gate.resolvePausedCompaction({
        ok: true,
        compacted: false,
        reason: "no_real_history",
        cause: "output_allowance_exhausted",
      }),
    ).toEqual({ action: "failed", reason: "no_real_history" });
    expect(gate.consumeThresholdSuppression()).toBe(false);
  });
});

describe("createPlayerOneCompactionContinuationGate", () => {
  it.each([
    ["compacted", { ok: true, compacted: true }],
    ["found nothing to reduce", { ok: true, compacted: false, reason: "keep_recent_consumed_history" }],
    ["had no history", { ok: true, compacted: false, reason: "no_real_history" }],
    ["failed", { ok: false, compacted: false, reason: "provider error" }],
    ["could not fit", { ok: true, compacted: false, reason: "newest_turn_exceeds_model_window" }],
  ] as const)("resumes the turn an agent's own compaction paused when it %s", (_outcome, result) => {
    const gate = createPlayerOneCompactionContinuationGate();
    expect(gate.resolvePausedCompaction({ ...result, cause: "agent_requested" })).toEqual({
      action: "resume_after_compaction",
    });
    expect(gate.consumeThresholdSuppression()).toBe(false);
  });

  it("consumes a no-history threshold bypass exactly once", () => {
    const gate = createPlayerOneCompactionContinuationGate();

    expect(
      gate.resolvePausedCompaction({
        ok: true,
        compacted: false,
        reason: "no_real_history",
      }),
    ).toEqual({ action: "retry_once_without_threshold", reason: "no_real_history" });
    expect(gate.consumeThresholdSuppression()).toBe(true);
    expect(gate.consumeThresholdSuppression()).toBe(false);
  });

  it.each(["base_prompt_exceeds_model_window", "newest_turn_exceeds_model_window"] as const)(
    "preserves the typed impossible-fit outcome %s",
    (reason) => {
      const gate = createPlayerOneCompactionContinuationGate();

      expect(gate.resolvePausedCompaction({ ok: true, compacted: false, reason })).toEqual({
        action: "impossible_fit",
        reason,
      });
      expect(gate.consumeThresholdSuppression()).toBe(false);
    },
  );
});
