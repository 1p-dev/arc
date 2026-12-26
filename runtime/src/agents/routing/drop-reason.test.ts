import { describe, expect, it } from "vitest";
import { describeTraceReason, formatDisplacementDetail, formatTraceStep } from "../../canon/displacement.js";
import { formatRouteDropReason, NEEDS_OK_DROP_TEXT } from "./drop-reason.js";

// Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use. A chat model
// the operator allowed whose account bills and was never allowed for chat is passed over, and the substitution card must
// say it waits for their OK, not that its accounts are "used only when you pick them" (their own choice).
describe("the substitution card for a row that waits for the operator's OK", () => {
  it("says it needs the operator's OK, and keeps the old words for a plain kept-out account", () => {
    expect(formatRouteDropReason("account_not_routable", { needsOk: true })).toBe(NEEDS_OK_DROP_TEXT);
    expect(NEEDS_OK_DROP_TEXT).toMatch(/^Needs your OK/);
    expect(formatRouteDropReason("account_not_routable")).toBe("Its accounts are used only when you pick them");
    // Only the account level is held for an OK: another reason keeps its own words.
    expect(formatRouteDropReason("model_not_routable", { needsOk: true })).toBe("Switched off for chat by you");
  });

  it("names the model and where to give the OK in the card's second line", () => {
    const detail = formatDisplacementDetail({ reason: "account_not_routable", from: "xai/grok-5", needsOk: true });
    expect(detail).toContain("xai/grok-5");
    expect(detail).toContain("needs your OK");
    expect(detail).toContain("Allow on Routing & Models → Chat & Rules");
    expect(formatDisplacementDetail({ reason: "account_not_routable", from: "xai/grok-5" })).toContain(
      "only when you pick them",
    );
  });

  it("says so in the explainer's trace line too", () => {
    expect(describeTraceReason("account_not_routable", { needsOk: true })).toMatch(/^needs your OK/);
    expect(
      formatTraceStep({ ref: "xai/grok-5", outcome: "skipped", reason: "account_not_routable", needsOk: true }),
    ).toContain("Skipped xai/grok-5 — needs your OK");
  });
});
