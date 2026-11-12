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

/** A scheduler for a session whose trigger is a percentage, already over its threshold. */
function crossedTrigger() {
  const scheduler = createPlayerOneCompactionScheduler({ boundaries, measuredTrigger: true });
  const request = scheduler.observeMeasuredPromptTokens(108_000);
  return { scheduler, request };
}

describe("the session's trigger in the scheduler", () => {
  it("raises one request when a reply's measured request reaches the threshold", () => {
    const onTrigger = vi.fn();
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, measuredTrigger: true, onTrigger });

    expect(scheduler.observeMeasuredPromptTokens(107_999)).toBeUndefined();
    expect(scheduler.observeMeasuredPromptTokens(108_000)).toMatchObject({
      mechanism: "local_player_one",
      cause: "measured_threshold",
      measuredPromptTokens: 108_000,
      boundaries,
    });
    expect(onTrigger).toHaveBeenCalledOnce();
  });

  it("holds the request until its seam: a later, smaller figure does not cancel it", () => {
    const onTrigger = vi.fn();
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, measuredTrigger: true, onTrigger });
    const request = scheduler.observeMeasuredPromptTokens(110_000);
    const refreshed = { ...boundaries, compactionTriggerTokens: 112_000 };

    const held = scheduler.observeMeasuredPromptTokens(1_000, refreshed);
    expect(held).toMatchObject({ cause: "measured_threshold", measuredPromptTokens: 110_000, boundaries: refreshed });
    expect(held).not.toBe(request);
    expect(scheduler.getPendingRequest()).toBe(held);
    expect(onTrigger).toHaveBeenCalledOnce();
    expect(() => pauseForPendingPlayerOneCompaction(scheduler)).toThrowError(PlayerOneCompactionSafeSeamPause);
  });

  it('never raises one when the trigger is "full": a request that no longer fits is what compacts', () => {
    const scheduler = createPlayerOneCompactionScheduler({ boundaries });

    expect(scheduler.observeMeasuredPromptTokens(128_000)).toBeUndefined();
    expect(scheduler.getPendingRequest()).toBeUndefined();
    expect(() => pauseForPendingPlayerOneCompaction(scheduler)).not.toThrow();
  });

  it("after its own compaction, waits for a reply measured under the threshold before it fires again", () => {
    const scheduler = createPlayerOneCompactionScheduler({
      boundaries,
      measuredTrigger: true,
      measuredTriggerArmed: false,
    });

    // The compaction could not bring the session under the threshold.
    expect(scheduler.observeMeasuredPromptTokens(120_000)).toBeUndefined();
    // Under it once, the trigger is armed again.
    expect(scheduler.observeMeasuredPromptTokens(100_000)).toBeUndefined();
    expect(scheduler.observeMeasuredPromptTokens(108_500)).toMatchObject({ cause: "measured_threshold" });
  });

  it("does not trigger while OpenAI server compaction owns the boundary", () => {
    const scheduler = createPlayerOneCompactionScheduler({
      boundaries: { ...boundaries, suppression: "openai_server" },
      measuredTrigger: true,
    });

    expect(scheduler.observeMeasuredPromptTokens(128_000)).toBeUndefined();
    expect(scheduler.requestImmediateCompaction("output_allowance_exhausted")).toBeUndefined();
  });

  it("does not trigger when the base prompt alone cannot fit", () => {
    const scheduler = createPlayerOneCompactionScheduler({
      boundaries: { ...boundaries, impossibleFitReason: "base_prompt_exceeds_model_window" },
      measuredTrigger: true,
    });

    expect(scheduler.observeMeasuredPromptTokens(128_000)).toBeUndefined();
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("ignores a figure that is not a count: %s", (figure) => {
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, measuredTrigger: true });

    expect(scheduler.observeMeasuredPromptTokens(figure)).toBeUndefined();
  });

  it("gives way to the output floor, which compacts forced", () => {
    const { scheduler } = crossedTrigger();

    expect(scheduler.requestImmediateCompaction("output_allowance_exhausted")?.cause).toBe(
      "output_allowance_exhausted",
    );
    // The floor's request is held in turn.
    expect(scheduler.observeMeasuredPromptTokens(130_000)?.cause).toBe("output_allowance_exhausted");
  });
});

describe("createPlayerOneCompactionScheduler", () => {
  it("requests immediate compaction when provider output allowance is exhausted", () => {
    const onTrigger = vi.fn();
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, onTrigger });

    expect(scheduler.requestImmediateCompaction("output_allowance_exhausted")).toMatchObject({
      mechanism: "local_player_one",
      cause: "output_allowance_exhausted",
      boundaries,
    });
    expect(scheduler.observeMeasuredPromptTokens(1)).toMatchObject({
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
    expect(scheduler.observeMeasuredPromptTokens(1_000)).toMatchObject({ cause: "agent_requested" });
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
    expect(scheduler.observeMeasuredPromptTokens(1_000)).toMatchObject({ cause: "user_requested" });
    // "Compact now" while the agent's own request is pending is one compaction.
    expect(scheduler.requestImmediateCompaction("agent_requested")?.cause).toBe("user_requested");
    expect(onTrigger).toHaveBeenCalledOnce();

    const asked = createPlayerOneCompactionScheduler({ boundaries });
    asked.requestImmediateCompaction("agent_requested");
    expect(asked.requestImmediateCompaction("user_requested")?.cause).toBe("agent_requested");
  });

  it.each(["agent_requested", "user_requested"] as const)(
    "lets %s take the place of the trigger's pending request: one compaction, made as asked",
    (cause) => {
      const onTrigger = vi.fn();
      const scheduler = createPlayerOneCompactionScheduler({ boundaries, measuredTrigger: true, onTrigger });
      scheduler.observeMeasuredPromptTokens(108_000);

      expect(scheduler.requestImmediateCompaction(cause)).toMatchObject({ cause });
      expect(scheduler.getPendingRequest()?.cause).toBe(cause);
      expect(onTrigger).toHaveBeenCalledOnce();
      // Once asked, a later crossing does not take it back.
      expect(scheduler.observeMeasuredPromptTokens(120_000)?.cause).toBe(cause);
    },
  );

  it("resumes the turn the operator's compaction paused, whatever became of it", () => {
    const gate = createPlayerOneCompactionContinuationGate();
    expect(gate.resolvePausedCompaction({ ok: false, compacted: false, cause: "user_requested" })).toEqual({
      action: "resume_after_compaction",
    });
  });

  it("pauses before the next provider subcall after a post-call crossing", () => {
    // message_end is authoritative, but tools from that assistant message must
    // finish before compaction. The following pre-call transform is the safe seam.
    const { scheduler } = crossedTrigger();

    expect(() => pauseForPendingPlayerOneCompaction(scheduler)).toThrowError(PlayerOneCompactionSafeSeamPause);
    expect(scheduler.getPendingRequest()).toMatchObject({
      mechanism: "local_player_one",
      cause: "measured_threshold",
      measuredPromptTokens: 108_000,
    });
  });

  it("keeps the pause request when Pi swallows the transform error and reports zero usage", async () => {
    const sessionDir = mkdtempSync(path.join(tmpdir(), "player-one-compaction-safe-seam-"));
    const { scheduler } = crossedTrigger();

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
          scheduler.observeMeasuredPromptTokens(event.message.usage.input);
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
      // The zero-usage reply Pi writes for the pause neither cancels the
      // request nor counts as a measurement.
      expect(scheduler.getPendingRequest()).toBe(pausedRequest);
      expect(pausedRequest).toMatchObject({
        mechanism: "local_player_one",
        cause: "measured_threshold",
        measuredPromptTokens: 108_000,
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
    const { request } = crossedTrigger();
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
    const { request } = crossedTrigger();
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
    const scheduler = createPlayerOneCompactionScheduler({ boundaries, measuredTrigger: true });

    expect(() => pauseForPendingPlayerOneCompaction(scheduler)).not.toThrow();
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
    expect(gate.consumeTriggerDisarm()).toBe(false);
  });

  it.each([
    ["compacted", { ok: true, compacted: true }],
    ["had no history", { ok: true, compacted: false, reason: "no_real_history" }],
    ["failed", { ok: false, compacted: false, reason: "provider error" }],
    ["could not fit", { ok: true, compacted: false, reason: "newest_turn_exceeds_model_window" }],
  ] as const)(
    "resumes the turn the trigger paused when its compaction %s, and disarms the next attempt's trigger once",
    (_outcome, result) => {
      const gate = createPlayerOneCompactionContinuationGate();
      expect(gate.resolvePausedCompaction({ ...result, cause: "measured_threshold" })).toEqual({
        action: "resume_after_compaction",
      });
      expect(gate.consumeTriggerDisarm()).toBe(true);
      expect(gate.consumeTriggerDisarm()).toBe(false);
    },
  );

  it("ends the turn when the output floor's compaction frees nothing", () => {
    const gate = createPlayerOneCompactionContinuationGate();

    expect(
      gate.resolvePausedCompaction({
        ok: true,
        compacted: false,
        reason: "no_real_history",
        cause: "output_allowance_exhausted",
      }),
    ).toEqual({ action: "failed", reason: "no_real_history" });
    expect(gate.consumeTriggerDisarm()).toBe(false);
  });

  it.each(["base_prompt_exceeds_model_window", "newest_turn_exceeds_model_window"] as const)(
    "preserves the typed impossible-fit outcome %s",
    (reason) => {
      const gate = createPlayerOneCompactionContinuationGate();

      expect(
        gate.resolvePausedCompaction({ ok: true, compacted: false, reason, cause: "output_allowance_exhausted" }),
      ).toEqual({
        action: "impossible_fit",
        reason,
      });
      expect(gate.consumeTriggerDisarm()).toBe(false);
    },
  );
});
