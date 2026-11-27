import { describe, expect, it } from "vitest";
import { explainDisplacement, type TraceStep } from "../canon/displacement.js";
import {
  buildFallbackAttemptSummaries,
  buildFallbackNotice,
  resolveActiveFallbackState,
  resolveFallbackTransition,
  shouldPromoteFallback,
  type FallbackNoticeState,
} from "./fallback-state.js";

const baseAttempt = {
  provider: "fireworks",
  model: "fireworks/minimax-m2p5",
  error: "Provider fireworks is in cooldown (all profiles unavailable)",
  reason: "rate_limit" as const,
};

describe("shouldPromoteFallback", () => {
  const attemptWith = (reason: string) => [{ ...baseAttempt, reason }] as Parameters<typeof shouldPromoteFallback>[0];

  it.each(["billing", "auth", "auth_permanent", "model_not_found"])(
    "promotes when the selected model failed with durable reason %s",
    (reason) => {
      expect(shouldPromoteFallback(attemptWith(reason))).toBe(true);
    },
  );

  // Operator, 2026-08-20: a transient fault must not pin the chat to its
  // fallback -- the next turn returns to the primary organically.
  it.each(["rate_limit", "overloaded", "unknown", "timeout", ""])(
    "does not promote on transient/one-off reason %s",
    (reason) => {
      expect(shouldPromoteFallback(attemptWith(reason))).toBe(false);
    },
  );

  it("does not promote when there were no attempts", () => {
    expect(shouldPromoteFallback([])).toBe(false);
  });

  it("gates on the first attempt (the selected model), not later candidates", () => {
    // Selected model failed with a one-off; a later candidate hit a rate limit.
    // The selection itself isn't durably unavailable, so don't change it.
    const attempts = [
      { ...baseAttempt, reason: "unknown" },
      { ...baseAttempt, reason: "rate_limit" },
    ] as Parameters<typeof shouldPromoteFallback>[0];
    expect(shouldPromoteFallback(attempts)).toBe(false);
  });
});

describe("fallback-state", () => {
  it("treats fallback as active only when state matches selected and active refs", () => {
    const state: FallbackNoticeState = {
      fallbackNoticeSelectedModel: "fireworks/minimax-m2p5",
      fallbackNoticeActiveModel: "deepinfra/moonshotai/Kimi-K2.5",
      fallbackNoticeReason: "rate limit",
    };

    const resolved = resolveActiveFallbackState({
      selectedModelRef: "fireworks/minimax-m2p5",
      activeModelRef: "deepinfra/moonshotai/Kimi-K2.5",
      state,
    });

    expect(resolved.active).toBe(true);
    expect(resolved.reason).toBe("rate limit");
  });

  it("does not treat runtime drift as fallback when persisted state does not match", () => {
    const state: FallbackNoticeState = {
      fallbackNoticeSelectedModel: "anthropic/claude",
      fallbackNoticeActiveModel: "deepinfra/moonshotai/Kimi-K2.5",
      fallbackNoticeReason: "rate limit",
    };

    const resolved = resolveActiveFallbackState({
      selectedModelRef: "fireworks/minimax-m2p5",
      activeModelRef: "deepinfra/moonshotai/Kimi-K2.5",
      state,
    });

    expect(resolved.active).toBe(false);
    expect(resolved.reason).toBeUndefined();
  });

  it("marks fallback transition when selected->active pair changes", () => {
    const resolved = resolveFallbackTransition({
      selectedProvider: "fireworks",
      selectedModel: "fireworks/minimax-m2p5",
      activeProvider: "deepinfra",
      activeModel: "moonshotai/Kimi-K2.5",
      attempts: [baseAttempt],
      state: {},
    });

    expect(resolved.fallbackActive).toBe(true);
    expect(resolved.fallbackTransitioned).toBe(true);
    expect(resolved.fallbackCleared).toBe(false);
    expect(resolved.stateChanged).toBe(true);
    expect(resolved.reasonSummary).toBe("Provider fireworks is in cooldown (all profiles unavailable)");
    expect(resolved.nextState.selectedModel).toBe("fireworks/minimax-m2p5");
    expect(resolved.nextState.activeModel).toBe("deepinfra/moonshotai/Kimi-K2.5");
  });

  it("normalizes fallback reason whitespace for summaries", () => {
    const resolved = resolveFallbackTransition({
      selectedProvider: "fireworks",
      selectedModel: "fireworks/minimax-m2p5",
      activeProvider: "deepinfra",
      activeModel: "moonshotai/Kimi-K2.5",
      attempts: [{ ...baseAttempt, error: "", reason: "rate_limit\n\tburst" }],
      state: {},
    });

    // Standalone reason lines start with a capital (operator, 2026-08-21).
    expect(resolved.reasonSummary).toBe("Rate limit burst");
  });

  it("refreshes reason when fallback remains active with same model pair", () => {
    const resolved = resolveFallbackTransition({
      selectedProvider: "fireworks",
      selectedModel: "fireworks/minimax-m2p5",
      activeProvider: "deepinfra",
      activeModel: "moonshotai/Kimi-K2.5",
      attempts: [{ ...baseAttempt, error: "", reason: "timeout" }],
      state: {
        fallbackNoticeSelectedModel: "fireworks/minimax-m2p5",
        fallbackNoticeActiveModel: "deepinfra/moonshotai/Kimi-K2.5",
        fallbackNoticeReason: "rate limit",
      },
    });

    expect(resolved.fallbackTransitioned).toBe(false);
    expect(resolved.stateChanged).toBe(true);
    expect(resolved.nextState.reason).toBe("Timeout");
  });

  it("surfaces a short provider error instead of only its classification", () => {
    const resolved = resolveFallbackTransition({
      selectedProvider: "xai",
      selectedModel: "grok-4.5",
      activeProvider: "openai-codex",
      activeModel: "gpt-5.6-terra",
      attempts: [
        {
          provider: "xai",
          model: "grok-4.5",
          error: '403 "The model grok-4.5 is not available in your region."',
          reason: "model_not_found",
          status: 403,
        },
      ],
      state: {},
    });

    expect(resolved.reasonSummary).toBe("The model grok-4.5 is not available in your region");
  });

  it("marks fallback as cleared when runtime returns to selected model", () => {
    const resolved = resolveFallbackTransition({
      selectedProvider: "fireworks",
      selectedModel: "fireworks/minimax-m2p5",
      activeProvider: "fireworks",
      activeModel: "fireworks/minimax-m2p5",
      attempts: [],
      state: {
        fallbackNoticeSelectedModel: "fireworks/minimax-m2p5",
        fallbackNoticeActiveModel: "deepinfra/moonshotai/Kimi-K2.5",
        fallbackNoticeReason: "rate limit",
      },
    });

    expect(resolved.fallbackActive).toBe(false);
    expect(resolved.fallbackCleared).toBe(true);
    expect(resolved.fallbackTransitioned).toBe(false);
    expect(resolved.stateChanged).toBe(true);
    expect(resolved.nextState.selectedModel).toBeUndefined();
    expect(resolved.nextState.activeModel).toBeUndefined();
    expect(resolved.nextState.reason).toBeUndefined();
  });

  it("composes the channel fallback notice and attempt summaries through canon displacement.ts with compile drops", () => {
    const now = 1_787_260_000_000;
    const priorTrace: TraceStep[] = [
      { ref: "openai-codex/gpt-5.6-terra", outcome: "skipped", reason: "provider_disabled" },
    ];
    const attempts = [
      {
        provider: "fireworks",
        model: "fireworks/minimax-m2p5",
        error: "Provider fireworks is in cooldown (all profiles unavailable)",
        reason: "rate_limit",
        dispatched: false,
        until: now + 10 * 60_000,
      },
      {
        provider: "xai",
        model: "grok-4.6",
        error: "unauthorized",
        reason: "auth",
        dispatched: true,
      },
    ];

    const notice = buildFallbackNotice({
      selectedProvider: "fireworks",
      selectedModel: "fireworks/minimax-m2p5",
      activeProvider: "deepinfra",
      activeModel: "moonshotai/Kimi-K2.5",
      attempts,
      priorTrace,
      now,
    });

    const expected = explainDisplacement({
      selection: "runtime",
      chosenRef: "fireworks/minimax-m2p5",
      now,
      steps: [
        { ref: "openai-codex/gpt-5.6-terra", outcome: "skipped", reason: "provider_disabled" },
        { ref: "fireworks/minimax-m2p5", outcome: "skipped", reason: "rate_limit", until: now + 10 * 60_000 },
        { ref: "xai/grok-4.6", outcome: "failed", reason: "auth" },
        { ref: "deepinfra/moonshotai/Kimi-K2.5", outcome: "served" },
      ],
    });

    expect(notice).toBe(`↪️ ${expected.headline} ${expected.why}`);
    expect(
      buildFallbackAttemptSummaries(attempts, {
        chosenRef: "fireworks/minimax-m2p5",
        priorTrace,
        now,
      }),
    ).toEqual(expected.errors.map((entry) => entry.text));
    const resolved = resolveFallbackTransition({
      selectedProvider: "fireworks",
      selectedModel: "fireworks/minimax-m2p5",
      activeProvider: "deepinfra",
      activeModel: "moonshotai/Kimi-K2.5",
      attempts,
      state: {},
      priorTrace,
      now,
    });
    expect(resolved.attemptSummaries).toEqual(expected.errors.map((entry) => entry.text));
  });
});
