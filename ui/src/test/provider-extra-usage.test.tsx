/**
 * Extra usage (Anthropic usage credits) on the provider panels.
 *
 * When a subscription window reads 100% and credits are paying for the
 * overflow, the user is spending real money on an account the UI would
 * otherwise show as simply "full". That has to be said, with the warning glyph,
 * on every panel that shows the account's usage -- and it has to be said the
 * same way, which is why the three states are decided once in
 * `describeExtraUsage` and rendered by one component.
 *
 * Nothing renders when extra usage is absent or off: absent data is not a claim.
 */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ExtraUsageRow } from "@/components/ExtraUsageRow";
import { describeExtraUsage, type ProviderUsageSnapshot } from "@/gateway/providerUsage";

const MAXED = [
  { label: "5h", usedPercent: 100, resetAt: Date.now() + 3_600_000 },
  { label: "Week", usedPercent: 78 },
];
const UNDER = [{ label: "5h", usedPercent: 20 }];

function snapshot(
  windows: ProviderUsageSnapshot["windows"],
  extraUsage: ProviderUsageSnapshot["extraUsage"],
): Pick<ProviderUsageSnapshot, "windows" | "extraUsage"> {
  return { windows, extraUsage };
}

const SERVING = {
  enabled: true,
  canServe: true,
  usedPercent: 75,
  usedCredits: 75,
  monthlyLimit: 100,
  currency: "USD",
} as const;

describe("describeExtraUsage", () => {
  it("says nothing when the account reports no extra usage", () => {
    expect(describeExtraUsage(snapshot(MAXED, undefined))).toBeNull();
  });

  it("says nothing when extra usage is switched off", () => {
    expect(describeExtraUsage(snapshot(MAXED, { enabled: false, canServe: false }))).toBeNull();
  });

  it("warns, with amounts, once a window is full and credits are paying", () => {
    expect(describeExtraUsage(snapshot(MAXED, SERVING))).toEqual({
      tone: "warning",
      text: "On extra usage credits: 75.00 of 100.00 USD this month (75%)",
    });
  });

  it("stays quiet while the windows are under the limit", () => {
    expect(describeExtraUsage(snapshot(UNDER, SERVING))).toEqual({
      tone: "quiet",
      text: "Extra usage enabled (75% of monthly limit used)",
    });
  });

  it("reports a reached spend limit as an error, whatever the windows read", () => {
    expect(
      describeExtraUsage(snapshot(UNDER, { enabled: true, canServe: false, spendLimitReached: true })),
    ).toEqual({ tone: "error", text: "Extra usage spend limit reached" });
  });

  it("a full model-only meter is not the account running on credits", () => {
    const modelOnly = [{ label: "Fable 5", usedPercent: 100, accountWide: false }];

    expect(describeExtraUsage(snapshot(modelOnly, SERVING))?.tone).toBe("quiet");
  });

  it("drops the amounts rather than inventing them when the provider omits them", () => {
    expect(describeExtraUsage(snapshot(MAXED, { enabled: true, canServe: true, usedPercent: 12 }))).toEqual({
      tone: "warning",
      text: "On extra usage credits: (12%)",
    });
  });
});

describe("ExtraUsageRow", () => {
  it("renders the warning line with a glyph the screen reader skips", () => {
    const { container } = render(<ExtraUsageRow snapshot={snapshot(MAXED, SERVING)} />);

    expect(screen.getByText("On extra usage credits: 75.00 of 100.00 USD this month (75%)")).toBeInTheDocument();
    expect(container.querySelector("svg[aria-hidden='true']")).not.toBeNull();
  });

  it("renders the quiet line without a glyph", () => {
    const { container } = render(<ExtraUsageRow snapshot={snapshot(UNDER, SERVING)} />);

    expect(screen.getByText("Extra usage enabled (75% of monthly limit used)")).toBeInTheDocument();
    expect(container.querySelector("svg")).toBeNull();
  });

  it("renders the spend-limit line in the error colour", () => {
    render(
      <ExtraUsageRow snapshot={snapshot(MAXED, { enabled: true, canServe: false, spendLimitReached: true })} />,
    );

    expect(screen.getByText("Extra usage spend limit reached").closest("p")).toHaveClass("text-destructive");
  });

  it("renders nothing at all when there is no extra usage", () => {
    const { container } = render(<ExtraUsageRow snapshot={snapshot(MAXED, undefined)} />);

    expect(container).toBeEmptyDOMElement();
  });
});
