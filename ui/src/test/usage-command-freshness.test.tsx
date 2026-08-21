/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderIssue, ProviderUsageSummary } from "@/gateway/providerUsage";

const state = vi.hoisted(() => ({
  usage: null as ProviderUsageSummary | null,
}));

vi.mock("@/gateway/jobsApi", () => ({
  useProviderUsage: () => ({
    data: state.usage,
    loading: false,
    refreshing: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/components/ProviderDetailModal", () => ({
  providerStatusUrl: () => undefined,
}));

import { UsageCommandButton } from "@/components/chat/UsageCommandButton";

describe("UsageCommandButton freshness", () => {
  const now = 1_000_000;
  const refreshIssue: ProviderIssue = {
    reason: "timeout",
    severity: "warning",
    title: "Usage update delayed",
    message: "The provider did not answer in time.",
    action: "retry",
    actionLabel: "Retry",
    attention: false,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    state.usage = {
      updatedAt: now - 65_000,
      providers: [
        {
          provider: "anthropic",
          displayName: "Claude",
          windows: [{ label: "Session", usedPercent: 42 }],
          lastSuccessAt: now - 65_000,
        },
      ],
    };
  });

  afterEach(() => vi.useRealTimers());

  it("renders updated, refreshing and retrying states as visible text", () => {
    const view = render(<UsageCommandButton />);
    fireEvent.click(screen.getByRole("button", { name: "Commands and usage" }));
    expect(screen.getByText("Updated 1m ago")).toBeInTheDocument();

    state.usage = {
      ...state.usage!,
      providers: [{ ...state.usage!.providers[0], refreshing: true }],
    };
    view.rerender(<UsageCommandButton />);
    expect(screen.getByText("Updated 1m ago · refreshing")).toBeInTheDocument();

    state.usage = {
      ...state.usage!,
      providers: [
        {
          ...state.usage!.providers[0],
          refreshing: false,
          stale: true,
          nextRefreshAt: now + 185_000,
          refreshIssue: {
            message: refreshIssue.message,
            observedAt: now,
            retryAt: now + 125_000,
            issue: refreshIssue,
          },
        },
      ],
    };
    view.rerender(<UsageCommandButton />);
    // "retrying in" counts DOWN, so it rounds up: 3m05s reads "4m", meaning
    // "no more than four minutes". "Updated 1m ago" beside it counts UP and
    // still floors -- the same sentence carrying both intents, which is why
    // this row is worth keeping as one assertion rather than two.
    expect(screen.getByText("Updated 1m ago · retrying in 4m")).toBeInTheDocument();
  });

  it("renders pay-as-you-go balances without inventing a usage percentage", () => {
    state.usage = {
      updatedAt: now,
      providers: [
        {
          provider: "moonshot",
          displayName: "Kimi API",
          windows: [],
          balance: { label: "Available balance", amount: "49.58894", currency: "USD" },
          lastSuccessAt: now,
        },
      ],
    };

    render(<UsageCommandButton />);
    fireEvent.click(screen.getByRole("button", { name: "Commands and usage" }));

    expect(screen.getByText("Kimi API")).toBeInTheDocument();
    expect(screen.getByText("Available balance")).toBeInTheDocument();
    expect(screen.getByText("$49.59")).toBeInTheDocument();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  });
});
