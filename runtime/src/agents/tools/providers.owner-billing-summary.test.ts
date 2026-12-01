/**
 * `providers` list's `ownerBillingSummary` names who set a router or custom connection's billing, on the connection
 * and on each model (review-693 P2): the operator, an agent that confirmed it, or an agent the operator allowed.
 */
import { describe, expect, it } from "vitest";
import { withBillingWords } from "./providers.js";

const AT = "2026-11-30T20:00:00.000Z";

const summaryOf = (ownerBilling: Record<string, unknown>) =>
  withBillingWords({ id: "cliproxy:default", ownerBilling: { configurable: true, models: {}, ...ownerBilling } })
    .ownerBillingSummary as string;

describe("the list's owner billing summary", () => {
  it("names who set the connection's setting", () => {
    expect(summaryOf({ default: { mode: "flat_rate", by: "operator", at: AT } })).toMatch(
      /^Flat rate, set by the operator/,
    );
    expect(summaryOf({ default: { mode: "pay_per_use", by: "agent", at: AT, session: "s" } })).toMatch(
      /^Pay per use, set by an agent, confirmed/,
    );
    expect(summaryOf({ default: { mode: "free", by: "agent", at: AT, session: "s", allowedBy: "operator" } })).toMatch(
      /^Free, set by an agent, allowed by the operator/,
    );
    expect(summaryOf({})).toMatch(/^Not set \(/);
  });

  it("names who set each model's own setting", () => {
    const summary = summaryOf({
      models: {
        "gpt-x": { mode: "free", by: "agent", at: AT, session: "s", allowedBy: "operator" },
        "gpt-y": { mode: "pay_per_use", by: "operator", at: AT },
      },
    });
    expect(summary).toContain("gpt-x Free (set by an agent, allowed by the operator)");
    expect(summary).toContain("gpt-y Pay per use (set by the operator)");
    expect(summary).toContain("Flat rate and Free on the operator's Allow");
  });

  it("names the first eight models and counts the rest", () => {
    const models = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [`m${i}`, { mode: "free", by: "operator", at: AT }]),
    );
    expect(summaryOf({ models })).toContain("and 3 more");
  });
});
