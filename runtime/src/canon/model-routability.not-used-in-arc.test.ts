/**
 * A row kept out because every account that could serve it is off in Arc carries that reason through the rule
 * (`notUsedInArc`) to every drop and trace (`rowDropReason`: `not_used_in_arc`), worded as the switch it is (Use in
 * Arc, T-1206). Nothing lifts it, an allowed model on an account that cannot bill included.
 */
import { describe, expect, it } from "vitest";
import { describeTraceReason, formatDisplacementDetail, isOperatorIntentDisplacement } from "./displacement.js";
import { resolveRowRoutability, rowDropReason } from "./model-routability.js";

describe("a row whose accounts are off in Arc", () => {
  it("is kept out at the account level, says so, and drops as not_used_in_arc", () => {
    const verdict = resolveRowRoutability({
      kind: "chat",
      modelKey: "anthropic/opus",
      accountReason: "placed_not_routable",
      accountNotUsedInArc: true,
    });
    expect(verdict).toEqual({
      routable: false,
      level: "account",
      decidedBy: "account",
      reason: "placed_not_routable",
      drop: "account_not_routable",
      notUsedInArc: true,
    });
    expect(verdict.routable ? undefined : rowDropReason(verdict)).toBe("not_used_in_arc");
  });

  it("is not lifted by an allowed model, even on an account that cannot bill, and needs no OK", () => {
    const verdict = resolveRowRoutability({
      kind: "chat",
      modelKey: "anthropic/opus",
      accountReason: "placed_not_routable",
      accountCanBill: false,
      accountNotUsedInArc: true,
      allowedModels: new Set(["anthropic/opus"]),
    });
    expect(verdict).toMatchObject({ routable: false, level: "account", notUsedInArc: true });
    expect(verdict).not.toHaveProperty("needsOk");
  });

  it("leaves an account kept out by its place as it was", () => {
    const verdict = resolveRowRoutability({
      kind: "chat",
      modelKey: "anthropic/opus",
      accountReason: "placed_not_routable",
    });
    expect(verdict).not.toHaveProperty("notUsedInArc");
    expect(verdict.routable ? undefined : rowDropReason(verdict)).toBe("account_not_routable");
    // With no account reason, the flag alone keeps nothing out.
    expect(resolveRowRoutability({ kind: "chat", modelKey: "anthropic/opus", accountNotUsedInArc: true })).toEqual({
      routable: true,
      decidedBy: "nothing",
    });
  });

  it("is worded as the switch, the operator's own choice", () => {
    expect(describeTraceReason("not_used_in_arc")).toBe("not used in Arc (switched off in its account window)");
    expect(formatDisplacementDetail({ reason: "not_used_in_arc", from: "xai/grok-5" })).toBe(
      "The accounts of xai/grok-5's provider are not used in Arc (switched off in their account window)",
    );
    expect(isOperatorIntentDisplacement("not_used_in_arc")).toBe(true);
  });
});
