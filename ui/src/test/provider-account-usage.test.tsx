/**
 * Account usage meters in the provider detail modal (operator: "so when you
 * click an account you can also see its usage?").
 *
 * The rule these exist to hold is the honest-meter one: absent data must
 * render NOTHING. An empty bar reads as "zero used", which is a claim, and a
 * provider that reports no quota gives us no basis for it.
 */

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  usage: { updatedAt: 0, providers: [] as Array<Record<string, unknown>> },
}));

vi.mock("@/gateway/jobsApi", () => ({
  useProviderUsage: () => ({ data: state.usage, loading: false }),
}));

vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span>,
}));

import { ProviderDetailModal } from "@/components/ProviderDetailModal";

const PROFILE_ID = "openai-codex:default";

function renderModal(profileId?: string) {
  return render(
    <ProviderDetailModal
      open
      onOpenChange={() => {}}
      providerId="openai-codex"
      profileId={profileId}
      title="ChatGPT Subscription"
      account={{
        provider: "openai-codex",
        profileId: PROFILE_ID,
        profileSource: "oauth",
        email: "owner@example.com",
        fetchedAt: 1,
      }}
    />,
  );
}

describe("provider detail: this account's usage", () => {
  beforeEach(() => {
    state.usage = { updatedAt: Date.now(), providers: [] };
  });

  it("shows a meter per window, carrying its value for a screen reader", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: PROFILE_ID,
          windows: [{ label: "5-hour limit", usedPercent: 62 }],
        },
      ],
    };

    renderModal(PROFILE_ID);

    expect(screen.getByText("Usage")).toBeInTheDocument();
    const meter = screen.getByRole("meter", { name: /5-hour limit: 62% used/ });
    expect(meter).toHaveAttribute("aria-valuenow", "62");
    expect(meter).toHaveAttribute("aria-valuemax", "100");
  });

  // The requirement in the operator's brief, and the one most easily lost: a
  // provider with nothing to report gets no section, NOT an empty bar.
  it("renders nothing at all when the account reports no quota and no balance", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: PROFILE_ID,
          windows: [],
        },
      ],
    };

    renderModal(PROFILE_ID);

    expect(screen.queryByText("Usage")).not.toBeInTheDocument();
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
  });

  it("shows a prepaid balance for providers that report one instead of a quota", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: PROFILE_ID,
          windows: [],
          balance: { label: "Credit remaining", amount: "12.50", currency: "USD" },
        },
      ],
    };

    renderModal(PROFILE_ID);

    expect(screen.getByText("Credit remaining")).toBeInTheDocument();
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
  });

  // Retained figures are still the best answer to "how much have I used" --
  // but they must say they are retained rather than pass as current.
  it("says so when the figures are the last known ones", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: PROFILE_ID,
          windows: [{ label: "5-hour limit", usedPercent: 40 }],
          stale: true,
        },
      ],
    };

    renderModal(PROFILE_ID);

    expect(screen.getByText(/Last known figures/)).toBeInTheDocument();
  });

  // Two columns on a desktop (Frank, 2026-11-14): what the account does on the
  // left, what it is on the right. The split itself is a container query a
  // real browser proves (the gallery's shooter); this pins which card goes where.
  it("puts usage and billing in one column and the account's facts in the other", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: PROFILE_ID,
          windows: [{ label: "5-hour limit", usedPercent: 62 }],
        },
      ],
    };

    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai-codex"
        profileId={PROFILE_ID}
        title="ChatGPT"
        account={{ provider: "openai-codex", profileId: PROFILE_ID, profileSource: "oauth", email: "owner@example.com", planLabel: "ChatGPT Plus", fetchedAt: 1 }}
        uses={[
          { kind: "chat", phrase: "in_your_plan" },
          { kind: "image-generation", phrase: "plan_can_cost_extra" },
          { kind: "pdf-reading", phrase: "in_your_plan" },
        ]}
      />,
    );

    const use = document.querySelector('[data-provider-detail-column="use"]') as HTMLElement;
    const facts = document.querySelector('[data-provider-detail-column="facts"]') as HTMLElement;
    expect(use.querySelector("[data-provider-usage]")).not.toBeNull();
    // A chip per phrase, each naming the uses that bill that way.
    const billing = use.querySelector("[data-provider-billing]") as HTMLElement;
    expect(billing.querySelector('[data-billing="in_your_plan"]')?.parentElement?.textContent).toBe("In your planChat and reading PDFs");
    expect(billing.querySelector('[data-billing="plan_can_cost_extra"]')?.parentElement?.textContent).toBe("Plan, can cost extraMaking images");
    expect(facts.textContent).toContain("owner@example.com");
    expect(facts.querySelector("[data-provider-usage]")).toBeNull();
  });

  // Callers with no account context (and anything rendering this modal for a
  // credential rather than an account) must be unaffected.
  it("shows no usage section when the caller passes no profile", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: PROFILE_ID,
          windows: [{ label: "5-hour limit", usedPercent: 62 }],
        },
      ],
    };

    renderModal(undefined);

    expect(screen.queryByText("Usage")).not.toBeInTheDocument();
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
  });
});
