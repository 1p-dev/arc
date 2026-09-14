import { describe, expect, it } from "vitest";
import {
  describeTraceReason,
  explainDisplacement,
  formatSelectedModelDisplacementReason,
  type TraceStep,
} from "../canon/displacement.js";
import { presentTerminalModelFailure } from "./model-fallback-failure.js";
import { describeProviderIssue } from "./providers/provider-issue.js";

/**
 * Every card a consumer can meet after a plan-gated refusal (#732), and the one
 * word none of them may say.
 *
 * Operator ruling, 2026-09-14: a consumer knows `openai-codex` as their ChatGPT
 * subscription and has never heard of Codex, so a card that names it reads as
 * an unrelated product failing. The provider ID and the log lines keep the
 * spelling; every string a person reads does not.
 */

const REFUSAL = "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.";
const CHOSEN = "openai-codex/gpt-6-astra";

describe("what a chat reader is told when their account's plan lacks the model", () => {
  it("names the plan on the displacement card, on both of its lines", () => {
    const steps: TraceStep[] = [
      { ref: CHOSEN, outcome: "failed", reason: "model_unavailable_on_account" },
      { ref: "anthropic/claude-opus-5", outcome: "served" },
    ];

    expect(formatSelectedModelDisplacementReason({ steps, chosenRef: CHOSEN })).toBe(
      "Selected model is not included in any connected account's plan",
    );
    expect(describeTraceReason("model_unavailable_on_account")).toBe("not included in any connected account's plan");

    const explained = explainDisplacement({ selection: "pinned", chosenRef: CHOSEN, steps });
    expect(explained.why).toContain("not included in any connected account's plan");
    expect(explained.remedy).toContain("connect an account whose plan includes this one");
  });

  it("tells the reader the plan is the boundary when nothing served at all", () => {
    const card = presentTerminalModelFailure({
      attempts: [
        {
          provider: "openai-codex",
          model: "gpt-6-astra",
          error: REFUSAL,
          reason: "model_unavailable_on_account",
        },
      ],
    });

    expect(card).toMatchObject({
      reason: "model_unavailable_on_account",
      title: "No connected account includes this model",
    });
    expect(card.message).toContain("Every connected account was tried");
    // Not the routing-fault copy: nothing is misconfigured.
    expect(card.message).not.toContain("update this agent's fallback chain");
  });

  it("does not blame the provider setup on the account card", () => {
    const issue = describeProviderIssue({
      provider: "openai-codex",
      credentialType: "oauth",
      error: new Error(REFUSAL),
    });

    expect(issue).toMatchObject({
      reason: "model_unavailable_on_account",
      action: "choose_model",
      severity: "warning",
      attention: false,
    });
    expect(issue.title).toBe("ChatGPT plan does not include this model");
  });

  it("says ChatGPT, never Codex, on every one of them", () => {
    const steps: TraceStep[] = [
      { ref: CHOSEN, outcome: "failed", reason: "model_unavailable_on_account" },
      { ref: "anthropic/claude-opus-5", outcome: "served" },
    ];
    const explained = explainDisplacement({ selection: "pinned", chosenRef: CHOSEN, steps });
    const card = presentTerminalModelFailure({
      attempts: [
        { provider: "openai-codex", model: "gpt-6-astra", error: REFUSAL, reason: "model_unavailable_on_account" },
      ],
    });
    const issue = describeProviderIssue({
      provider: "openai-codex",
      credentialType: "oauth",
      error: new Error(REFUSAL),
    });

    for (const text of [
      formatSelectedModelDisplacementReason({ steps, chosenRef: CHOSEN }),
      describeTraceReason("model_unavailable_on_account"),
      explained.why,
      explained.remedy ?? "",
      card.title,
      card.message,
      issue.title,
      issue.message,
    ]) {
      // The model REF is the one place the provider id legitimately appears, so
      // it is excluded before the word is hunted for.
      expect(text.replaceAll(CHOSEN, "<ref>").toLowerCase(), text).not.toContain("codex");
    }
  });
});
