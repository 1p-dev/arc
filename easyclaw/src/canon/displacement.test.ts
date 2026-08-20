import { describe, expect, it } from "vitest";
import {
  formatDisplacementDetail,
  isOperatorIntentDisplacement,
  shouldAnnounceDisplacement,
} from "./displacement.js";

/**
 * Ruling 25 (operator, 2026-08-20): "no, we dont need to see ignored models in
 * general (hence ignored)" / "yes, unless you pinned it". The table below IS
 * the ruling; a change here is a ruling change, not a refactor.
 */
describe("shouldAnnounceDisplacement (ruling 25)", () => {
  it("is silent for an operator-ignored model on a default selection", () => {
    expect(shouldAnnounceDisplacement({ reason: "operator_ignored", selection: "default" })).toBe(
      false,
    );
    expect(shouldAnnounceDisplacement({ reason: "model_ignored", selection: "default" })).toBe(
      false,
    );
  });

  it("announces an ignored model that the user pinned or explicitly picked, every time", () => {
    expect(shouldAnnounceDisplacement({ reason: "model_ignored", selection: "pinned" })).toBe(true);
    expect(shouldAnnounceDisplacement({ reason: "model_ignored", selection: "explicit" })).toBe(
      true,
    );
    expect(shouldAnnounceDisplacement({ reason: "operator_ignored", selection: "pinned" })).toBe(
      true,
    );
  });

  it("keeps every other displacement announced on a default selection (provider-off stays, faults stay)", () => {
    for (const reason of [
      "provider_disabled",
      "provider_switched_off",
      "flagged_unavailable",
      "not_in_catalog",
      "unparseable",
      "provider_not_connected",
      "not_allowed",
    ] as const) {
      expect(shouldAnnounceDisplacement({ reason, selection: "default" })).toBe(true);
    }
  });
});

describe("formatDisplacementDetail", () => {
  it("owns the complete, capitalised second line for operator intent, no trailing stop", () => {
    expect(
      formatDisplacementDetail({ reason: "operator_ignored", from: "openai-codex/gpt-5.6-terra" }),
    ).toBe("You've ignored openai-codex/gpt-5.6-terra");
    expect(
      formatDisplacementDetail({ reason: "model_ignored", from: "anthropic/claude-opus-5" }),
    ).toBe("You've ignored anthropic/claude-opus-5");
    expect(
      formatDisplacementDetail({ reason: "provider_disabled", from: "openai-codex/gpt-5.6-terra" }),
    ).toBe("You've switched off the provider of openai-codex/gpt-5.6-terra");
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
