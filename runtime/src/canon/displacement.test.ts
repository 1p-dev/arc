import { describe, expect, it } from "vitest";
import { isContextOverflowError } from "../agents/pi-embedded-helpers/errors.js";
import {
  REFUSAL_STAYS_SENTENCE,
  describeTraceReason,
  formatDisplacementDetail,
  formatDisplacementRemedy,
  formatDisplacementWhy,
  formatFallbackNotice,
  formatTerminalWalkWhy,
  formatTraceStep,
  isOperatorIntentDisplacement,
  routeDroppedTraceSteps,
  shouldAnnounceDisplacement,
  CONTEXT_OVERFLOW_NOTICE,
  CONTEXT_RECOVERY_PRESERVED_NOTICE,
  formatImpossibleFitNotice,
} from "./displacement.js";

/**
 * Ruling 25 (operator, 2026-08-20): "no, we dont need to see ignored models in
 * general (hence ignored)" / "yes, unless you pinned it". The table below IS
 * the ruling; a change here is a ruling change, not a refactor.
 */
describe("shouldAnnounceDisplacement (ruling 25)", () => {
  it("is silent for an operator-ignored model on a default selection", () => {
    expect(shouldAnnounceDisplacement({ reason: "operator_ignored", selection: "default" })).toBe(false);
    expect(shouldAnnounceDisplacement({ reason: "model_ignored", selection: "default" })).toBe(false);
  });

  it("is silent for a switched-off provider on a default selection too (operator: provider-off joins ignore)", () => {
    expect(shouldAnnounceDisplacement({ reason: "provider_disabled", selection: "default" })).toBe(false);
    expect(shouldAnnounceDisplacement({ reason: "provider_switched_off", selection: "default" })).toBe(false);
    // Pinned and explicit keep warning (ruling 24).
    expect(shouldAnnounceDisplacement({ reason: "provider_switched_off", selection: "pinned" })).toBe(true);
    expect(shouldAnnounceDisplacement({ reason: "provider_disabled", selection: "explicit" })).toBe(true);
  });

  it("announces an ignored model that the user pinned or explicitly picked, every time", () => {
    expect(shouldAnnounceDisplacement({ reason: "model_ignored", selection: "pinned" })).toBe(true);
    expect(shouldAnnounceDisplacement({ reason: "model_ignored", selection: "explicit" })).toBe(true);
    expect(shouldAnnounceDisplacement({ reason: "operator_ignored", selection: "pinned" })).toBe(true);
  });

  it("keeps every fault displacement announced on a default selection", () => {
    for (const reason of [
      "flagged_unavailable",
      "not_in_catalog",
      "unparseable",
      "provider_not_connected",
      "router_name",
      "not_allowed",
    ] as const) {
      expect(shouldAnnounceDisplacement({ reason, selection: "default" })).toBe(true);
    }
  });
});

const NOW = 1_787_260_000_000;

describe("the explainer: trace rows, phrases, remedy, why", () => {
  it("phrases every reason plainly, with time to go on clocked ones", () => {
    expect(describeTraceReason("provider_disabled")).toBe("provider switched off by you");
    expect(describeTraceReason("operator_ignored")).toBe("ignored by you");
    expect(describeTraceReason("model_not_found")).toBe("model not found");
    expect(describeTraceReason("auth")).toBe("signed out on every usable account, needs reconnecting");
    expect(describeTraceReason("auth_permanent")).toBe("every usable account was rejected, needs reconnecting");
    expect(describeTraceReason("rate_limit", { until: NOW + 12 * 60_000, now: NOW })).toBe(
      "rate-limited, about 12 minutes to go",
    );
    expect(describeTraceReason("overloaded", { until: NOW + 2 * 3_600_000, now: NOW })).toBe(
      "provider overloaded, about 2 hours to go",
    );
    // An expired or missing clock says nothing about time.
    expect(describeTraceReason("rate_limit", { until: NOW - 1, now: NOW })).toBe("rate-limited");
    expect(describeTraceReason(undefined)).toBe("failed");
  });

  it("writes one sentence per row: Tried … / Serving from …", () => {
    expect(
      formatTraceStep({
        ref: "openai-codex/gpt-5.6-terra",
        outcome: "skipped",
        reason: "provider_disabled",
      }),
    ).toBe("Skipped openai-codex/gpt-5.6-terra — provider switched off by you.");
    expect(formatTraceStep({ ref: "xai/grok-4.6", outcome: "failed", reason: "auth" })).toBe(
      "Tried xai/grok-4.6 — signed out on every usable account, needs reconnecting.",
    );
    expect(formatTraceStep({ ref: "anthropic/claude-opus-5", outcome: "served" })).toBe(
      "Serving from anthropic/claude-opus-5.",
    );
    // A measured note rides in parentheses after the phrase.
    expect(
      formatTraceStep({
        ref: "openai-codex/gpt-5.6-terra",
        outcome: "skipped",
        reason: "context_too_small",
        note: "context window 400k can't hold this thread (~611k tokens)",
      }),
    ).toBe(
      "Skipped openai-codex/gpt-5.6-terra — too large for its context window (compaction) (context window 400k can't hold this thread (~611k tokens)).",
    );
  });

  it("keys the remedy to the reasons present, once each, always ending with another model", () => {
    expect(formatDisplacementRemedy(["provider_disabled", "provider_switched_off"])).toBe(
      "What you can do: re-enable the provider under Admin → Accounts & Pools, or pick another model.",
    );
    expect(formatDisplacementRemedy(["rate_limit", "auth"])).toBe(
      "What you can do: wait for it to recover, or reconnect the account under Admin → Accounts & Pools, or pick another model.",
    );
    expect(formatDisplacementRemedy(["unknown"])).toBe("What you can do: pick another model.");
  });

  it("composes the four-candidate walk the operator asked for, verbatim", () => {
    const why = formatDisplacementWhy({
      selection: "runtime",
      now: NOW,
      steps: [
        { ref: "openai-codex/gpt-5.6-terra", outcome: "skipped", reason: "provider_disabled" },
        { ref: "moonshot/kimi-k3", outcome: "skipped", reason: "rate_limit", until: NOW + 600_000 },
        { ref: "xai/grok-4.6", outcome: "failed", reason: "auth" },
        { ref: "anthropic/claude-opus-5", outcome: "served" },
      ],
    });
    expect(why).toBe(
      // WHY ranks the real failure first (grok, dispatched and failed), then the
      // passed-over candidates in walk order; TO is the whole chain; the remedy
      // follows the failure, not the incidental skips.
      "Why: xai/grok-4.6: signed out on every usable account, needs reconnecting; openai-codex/gpt-5.6-terra: provider switched off by you; moonshot/kimi-k3: rate-limited, about 10 minutes to go. " +
        "To: openai-codex/gpt-5.6-terra → moonshot/kimi-k3 → xai/grok-4.6 → anthropic/claude-opus-5 (serving). " +
        "What you can do: reconnect the account under Admin → Accounts & Pools, or pick another model.",
    );
  });

  it("leads with the pin and says it stays, for a pinned displacement", () => {
    expect(
      formatDisplacementWhy({
        selection: "pinned",
        chosenRef: "openai/gpt-4.1-mini",
        steps: [
          { ref: "openai/gpt-4.1-mini", outcome: "skipped", reason: "provider_switched_off" },
          { ref: "anthropic/claude-opus-4-5", outcome: "served" },
        ],
      }),
    ).toBe(
      "You pinned openai/gpt-4.1-mini. Why: openai/gpt-4.1-mini: provider switched off by you. To: openai/gpt-4.1-mini → anthropic/claude-opus-4-5 (serving). The chat stays pinned to openai/gpt-4.1-mini; it serves again as soon as that changes. What you can do: re-enable the provider under Admin → Accounts & Pools, or pick another model.",
    );
    expect(REFUSAL_STAYS_SENTENCE).toBe("The chat stays on its current model.");
  });

  it("says the pin was cleared when it cannot ever serve here (not in the catalogue, not allowed)", () => {
    expect(
      formatDisplacementWhy({
        selection: "pinned",
        chosenRef: "anthropic/claude-retired",
        pinKept: false,
        steps: [
          { ref: "anthropic/claude-retired", outcome: "skipped", reason: "not_in_catalog" },
          { ref: "openai/gpt-4.1-mini", outcome: "served" },
        ],
      }),
    ).toBe(
      "You pinned anthropic/claude-retired. Why: anthropic/claude-retired: not in the model catalogue. To: anthropic/claude-retired → openai/gpt-4.1-mini (serving). The pin to anthropic/claude-retired has been cleared; the chat now follows the default. What you can do: fix or replace the routing entry, or pick another model.",
    );
  });
});

describe("formatDisplacementDetail", () => {
  it("owns the complete, capitalised second line for operator intent, no trailing stop", () => {
    expect(formatDisplacementDetail({ reason: "operator_ignored", from: "openai-codex/gpt-5.6-terra" })).toBe(
      "You've ignored openai-codex/gpt-5.6-terra",
    );
    expect(formatDisplacementDetail({ reason: "model_ignored", from: "anthropic/claude-opus-5" })).toBe(
      "You've ignored anthropic/claude-opus-5",
    );
    expect(formatDisplacementDetail({ reason: "provider_disabled", from: "openai-codex/gpt-5.6-terra" })).toBe(
      "You've switched off the provider of openai-codex/gpt-5.6-terra",
    );
    expect(
      formatDisplacementDetail({
        reason: "provider_switched_off",
        from: "anthropic/claude-opus-5",
      }),
    ).toBe("You've switched off the provider of anthropic/claude-opus-5");
  });

  it("says nothing for faults: the recovery framing stays byte for byte", () => {
    for (const reason of [
      "flagged_unavailable",
      "not_in_catalog",
      "unparseable",
      "provider_not_connected",
      "not_allowed",
    ] as const) {
      expect(formatDisplacementDetail({ reason, from: "x/y" })).toBeUndefined();
    }
  });
});

describe("isOperatorIntentDisplacement", () => {
  it("is true for the operator's ignore and switch, false for every fault", () => {
    expect(isOperatorIntentDisplacement("operator_ignored")).toBe(true);
    expect(isOperatorIntentDisplacement("model_ignored")).toBe(true);
    expect(isOperatorIntentDisplacement("provider_disabled")).toBe(true);
    expect(isOperatorIntentDisplacement("provider_switched_off")).toBe(true);
    expect(isOperatorIntentDisplacement("flagged_unavailable")).toBe(false);
    expect(isOperatorIntentDisplacement("not_in_catalog")).toBe(false);
    expect(isOperatorIntentDisplacement("not_allowed")).toBe(false);
  });
});

describe("the terminal walk: nothing served", () => {
  it("says no model served, lists the walk, and leads the remedy with adding a fallback when none is configured", () => {
    expect(
      formatTerminalWalkWhy({
        fallbackConfigured: false,
        steps: [
          { ref: "openai-codex/gpt-5.6-terra", outcome: "failed", reason: "auth" },
          { ref: "openai-codex/gpt-5.5", outcome: "skipped", reason: "auth" },
        ],
      }),
    ).toBe(
      "No model could serve this turn. Why: openai-codex/gpt-5.6-terra: signed out on every usable account, needs reconnecting; openai-codex/gpt-5.5: signed out on every usable account, needs reconnecting. To: openai-codex/gpt-5.6-terra → openai-codex/gpt-5.5 (none served). No fallback is configured under Routes, so the chat stopped there. What you can do: add a fallback under Routes so the chat can continue on another model, or reconnect the account under Admin → Accounts & Pools, or pick another model.",
    );
  });

  it("keeps the remedy to the reasons when a fallback chain existed and still ran dry", () => {
    expect(
      formatTerminalWalkWhy({
        fallbackConfigured: true,
        steps: [
          { ref: "xai/grok-4.6", outcome: "failed", reason: "rate_limit" },
          { ref: "anthropic/claude-opus-5", outcome: "failed", reason: "overloaded" },
        ],
      }),
    ).toBe(
      "No model could serve this turn. Why: xai/grok-4.6: rate-limited; anthropic/claude-opus-5: provider overloaded. To: xai/grok-4.6 → anthropic/claude-opus-5 (none served). What you can do: wait for it to recover, or pick another model.",
    );
  });
});

describe("context-overflow notices (operator, 2026-08-21: customer-friendly words)", () => {
  it.each([
    {
      name: "base prompt, window and size known",
      params: {
        modelLabel: "GPT-5.6 Terra",
        reason: "base_prompt_exceeds_model_window" as const,
        contextWindowTokens: 16_000,
        promptTokens: 30_000,
      },
      expected:
        "Context overflow: this chat is too large for GPT-5.6 Terra: its context window (16k) can't hold the conversation (~30k tokens), and compacting can't make it fit. Start a new chat or pick a model with a bigger window.",
    },
    {
      name: "base prompt, nothing measured",
      params: {
        modelLabel: "openai/gpt-5.6-terra",
        reason: "base_prompt_exceeds_model_window" as const,
      },
      expected:
        "Context overflow: this chat is too large for openai/gpt-5.6-terra: its context window can't hold the conversation, and compacting can't make it fit. Start a new chat or pick a model with a bigger window.",
    },
    {
      name: "newest turn, window known",
      params: {
        modelLabel: "Claude Opus 5",
        reason: "newest_turn_exceeds_model_window" as const,
        contextWindowTokens: 200_000,
        promptTokens: 1_250_000,
      },
      expected:
        "Context overflow: this chat is too large for Claude Opus 5: its context window (200k) can't hold the latest message and its replies (~1.3M tokens) whole, so compacting can't help. Start a new chat, remove the large message, or pick a model with a bigger window.",
    },
  ])("says it in plain words: $name", ({ params, expected }) => {
    const notice = formatImpossibleFitNotice(params);
    expect(notice).toBe(expected);
    // The raw code belongs in the result's kind slot, never in the sentence.
    expect(notice).not.toContain("base_prompt");
    expect(notice).not.toContain("newest_turn");
    expect(notice).not.toContain("mandatory");
    // The lead the overflow detectors key on stays.
    expect(isContextOverflowError(notice)).toBe(true);
  });

  it("keeps the generic and recovery lines detectable and code-free", () => {
    expect(isContextOverflowError(CONTEXT_OVERFLOW_NOTICE)).toBe(true);
    expect(CONTEXT_OVERFLOW_NOTICE).toBe(
      "Context overflow: this chat is too large for the model's context window. Start a new chat, compact this one, or pick a model with a bigger window.",
    );
    expect(CONTEXT_RECOVERY_PRESERVED_NOTICE).toBe(
      "⚠️ This chat is too large for the model and could not be compacted automatically. Your conversation is preserved: try /compact, start a new chat, or switch to a model with a larger context window.",
    );
    for (const text of [CONTEXT_OVERFLOW_NOTICE, CONTEXT_RECOVERY_PRESERVED_NOTICE]) {
      expect(text).not.toMatch(/[a-z]+_[a-z_]+/);
    }
  });
});

describe("channel fallback notice and route-compile trace helpers", () => {
  it("converts route-compile drops into skipped trace steps in chain order", () => {
    expect(
      routeDroppedTraceSteps([
        { ref: "xai/grok-4.6", reason: "operator_ignored" },
        { ref: "openai/gpt-5", reason: "account_not_routable", needsOk: true },
      ]),
    ).toEqual([
      { ref: "xai/grok-4.6", outcome: "skipped", reason: "operator_ignored" },
      { ref: "openai/gpt-5", outcome: "skipped", reason: "account_not_routable", needsOk: true },
    ]);
  });

  it("composes the channel fallback notice from explainDisplacement and returns null when serving the chosen model", () => {
    expect(
      formatFallbackNotice({
        chosenRef: "anthropic/claude-opus-5",
        activeRef: "anthropic/claude-opus-5",
        steps: [],
      }),
    ).toBeNull();

    const notice = formatFallbackNotice({
      chosenRef: "xai/grok-4.6",
      activeRef: "anthropic/claude-opus-5",
      now: NOW,
      steps: [
        { ref: "openai-codex/gpt-5.6-terra", outcome: "skipped", reason: "provider_disabled" },
        { ref: "xai/grok-4.6", outcome: "failed", reason: "auth" },
      ],
    });
    expect(notice).toBe(
      "↪️ Fallen back to anthropic/claude-opus-5. " +
        "Why: xai/grok-4.6: signed out on every usable account, needs reconnecting; openai-codex/gpt-5.6-terra: provider switched off by you. " +
        "To: openai-codex/gpt-5.6-terra → xai/grok-4.6 → anthropic/claude-opus-5 (serving). " +
        "What you can do: reconnect the account under Admin → Accounts & Pools, or pick another model.",
    );
  });
});

describe("Player One AI's own sentences (A-1201-11)", () => {
  it("names Player One AI, never a model behind it, and the model the chat now uses", () => {
    expect(
      formatDisplacementDetail({
        reason: "plan_model_gone",
        from: "player-one-provider/player-one-ai",
        to: "anthropic/claude-opus-5",
      }),
    ).toBe("Player One AI is no longer on this install, so this chat now uses anthropic/claude-opus-5");
    expect(
      formatDisplacementDetail({
        reason: "plan_hides_model",
        from: "player-one-provider/claude-opus-5-5",
        to: "player-one-provider/player-one-ai",
      }),
    ).toBe(
      "player-one-provider/claude-opus-5-5 is not offered while Player One AI is on this install, so this chat now uses player-one-provider/player-one-ai",
    );
    expect(describeTraceReason("plan_model_gone")).toBe("no longer on this install");
  });

  it("is news on any selection, and never the operator's own doing", () => {
    for (const reason of ["plan_model_gone", "plan_hides_model"] as const) {
      expect(shouldAnnounceDisplacement({ reason, selection: "default" })).toBe(true);
      expect(isOperatorIntentDisplacement(reason)).toBe(false);
    }
  });
});
