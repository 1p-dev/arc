/**
 * Account usage meters in the provider detail modal (operator: "so when you
 * click an account you can also see its usage?").
 *
 * The rule these exist to hold is the honest-meter one: absent data must
 * render NOTHING. An empty bar reads as "zero used", which is a claim, and a
 * provider that reports no quota gives us no basis for it.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  usage: { updatedAt: 0, providers: [] as Array<Record<string, unknown>> },
  refreshing: false,
  error: null as string | null,
  refetch: (() => {}) as () => void,
}));

vi.mock("@/gateway/jobsApi", () => ({
  useProviderUsage: () => ({
    data: state.usage,
    loading: false,
    refreshing: state.refreshing,
    error: state.error,
    refetch: () => state.refetch(),
  }),
}));

vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span>,
}));

import { ProviderDetailModal } from "@/components/ProviderDetailModal";

const PROFILE_ID = "openai-codex:default";

function modal(profileId?: string) {
  return (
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
    />
  );
}

const renderModal = (profileId?: string) => render(modal(profileId));

/** This account's usage snapshot, as `usage.status` answers it. */
function snapshot(extra: Record<string, unknown>) {
  return { provider: "openai-codex", displayName: "ChatGPT", profileId: PROFILE_ID, windows: [], ...extra };
}

describe("provider detail: this account's usage", () => {
  beforeEach(() => {
    state.usage = { updatedAt: Date.now(), providers: [] };
    state.refreshing = false;
    state.error = null;
    state.refetch = () => {};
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

  // Retained figures from a failed refresh must say so; a normal due or
  // in-flight refresh with no failure states its status plainly instead.
  it("says the latest refresh did not get through only when refreshIssue or error is present", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: PROFILE_ID,
          windows: [{ label: "5-hour limit", usedPercent: 40 }],
          stale: true,
          refreshIssue: { message: "Upstream timed out", observedAt: Date.now() },
        },
      ],
    };

    renderModal(PROFILE_ID);

    expect(
      screen.getByText("Last known figures: the latest refresh did not get through (Upstream timed out)."),
    ).toBeInTheDocument();
  });

  it("says Refreshing… when stale with no issue while a refresh is in flight", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [
        snapshot({
          windows: [{ label: "5-hour limit", usedPercent: 40 }],
          stale: true,
          refreshing: true,
          lastSuccessAt: Date.now() - 2 * 60_000,
        }),
      ],
    };

    renderModal(PROFILE_ID);

    expect(screen.getByText("Refreshing…")).toBeInTheDocument();
    expect(screen.queryByText(/did not get through/)).not.toBeInTheDocument();
  });

  it("says Updated <age> ago when stale with no issue and not in flight", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [
        snapshot({
          windows: [{ label: "5-hour limit", usedPercent: 40 }],
          stale: true,
          lastSuccessAt: Date.now() - 3 * 60_000,
        }),
      ],
    };

    renderModal(PROFILE_ID);

    expect(screen.getByText("Updated 3m ago.")).toBeInTheDocument();
    expect(screen.queryByText(/did not get through/)).not.toBeInTheDocument();
  });

  it("says Refreshing soon when stale with no issue, not in flight, and no timestamp", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [
        snapshot({
          windows: [{ label: "5-hour limit", usedPercent: 40 }],
          stale: true,
        }),
      ],
    };

    renderModal(PROFILE_ID);

    expect(screen.getByText("Refreshing soon.")).toBeInTheDocument();
    expect(screen.queryByText(/did not get through/)).not.toBeInTheDocument();
  });

  it("shows Last known figures when the whole usage list refresh returns an error", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [snapshot({ windows: [{ label: "5-hour limit", usedPercent: 40 }] })],
    };
    state.error = "Gateway disconnected";

    renderModal(PROFILE_ID);

    expect(
      screen.getByText("Last known figures: the latest refresh did not get through (Gateway disconnected)."),
    ).toBeInTheDocument();
  });

  // Two columns on a desktop: controls on the left, usage meters at the top of
  // the right column above billing and account facts.
  it("puts usage at the top of the right column above account facts", () => {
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
    expect(use.querySelector("[data-provider-usage]")).toBeNull();
    // A chip per phrase, each naming the uses that bill that way.
    const billing = use.querySelector("[data-provider-billing]") as HTMLElement;
    expect(billing.querySelector('[data-billing="in_your_plan"]')?.parentElement?.textContent).toBe("In your planChat and reading PDFs");
    expect(billing.querySelector('[data-billing="plan_can_cost_extra"]')?.parentElement?.textContent).toBe("Plan, can cost extraMaking images");
    // Usage leads the right column, ahead of Account facts.
    expect(facts.querySelector("[data-provider-usage]")).not.toBeNull();
    expect(Array.from(facts.querySelectorAll("h3")).map((h) => h.textContent)).toEqual(["Usage", "Account"]);
    expect(facts.textContent).toContain("owner@example.com");
  });

  it("places Usage above Billing and Account in the right column when interactive Used for is present, and leaves accounts without meters unchanged", () => {
    const usedForProp = {
      accountName: "SuperGrok",
      biller: "xAI",
      nameOf: () => undefined,
      answer: {
        profileId: "xai:supergrok",
        stepOpen: false,
        rows: [{ kind: "chat" as const, place: "routable" as const, routable: true, phrase: "in_your_plan" as const, canBill: false }],
      },
    };
    const account = {
      provider: "xai",
      profileId: "xai:supergrok",
      profileSource: "oauth" as const,
      email: "owner@example.com",
      planLabel: "SuperGrok",
      fetchedAt: 1,
    };

    state.usage = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "xai",
          displayName: "xAI",
          profileId: "xai:supergrok",
          windows: [{ label: "Week", usedPercent: 25 }],
        },
      ],
    };

    const { unmount } = render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="xai"
        profileId="xai:supergrok"
        title="xAI"
        account={account}
        uses={usedForProp.answer.rows}
        usedFor={usedForProp}
      />,
    );

    const leftWithMeters = document.querySelector('[data-provider-detail-column="use"]') as HTMLElement;
    const rightWithMeters = document.querySelector('[data-provider-detail-column="facts"]') as HTMLElement;
    expect(leftWithMeters.querySelector("[data-provider-usage]")).toBeNull();
    expect(rightWithMeters.querySelector("[data-provider-usage]")).not.toBeNull();
    expect(Array.from(rightWithMeters.querySelectorAll("h3")).map((h) => h.textContent)).toEqual(["Usage", "Billing", "Account"]);
    unmount();

    // Without meters, the right column keeps Billing first, unchanged.
    state.usage = { updatedAt: Date.now(), providers: [] };
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="xai"
        profileId="xai:supergrok"
        title="xAI"
        account={account}
        uses={usedForProp.answer.rows}
        usedFor={usedForProp}
      />,
    );

    const rightWithoutMeters = document.querySelector('[data-provider-detail-column="facts"]') as HTMLElement;
    expect(rightWithoutMeters.querySelector("[data-provider-usage]")).toBeNull();
    expect(Array.from(rightWithoutMeters.querySelectorAll("h3")).map((h) => h.textContent)).toEqual(["Billing", "Account"]);
  });

  it("shows only Trains on your data in the left column when a caller passes a profile with usage and account facts, and omits the left column without a profile", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [snapshot({ windows: [{ label: "5-hour limit", usedPercent: 62 }] })],
    };

    const withProfile = renderModal(PROFILE_ID);

    const left = document.querySelector('[data-provider-detail-column="use"]') as HTMLElement;
    expect(left).not.toBeNull();
    expect(Array.from(left.querySelectorAll("h3")).map((h) => h.textContent)).toEqual(["Trains on your data"]);
    const facts = document.querySelector('[data-provider-detail-column="facts"]') as HTMLElement;
    expect(Array.from(facts.querySelectorAll("h3")).map((h) => h.textContent)).toEqual(["Usage", "Account"]);
    withProfile.unmount();

    renderModal(undefined);
    expect(document.querySelector('[data-provider-detail-column="use"]')).toBeNull();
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

describe("provider detail: refreshing this account's usage", () => {
  beforeEach(() => {
    state.refreshing = false;
    state.error = null;
    state.refetch = () => {};
  });

  // Frank, 2026-11-14: "can we have a refresh button on the usage panel". It
  // is the header panel's usage refresh (a forced usage.status), not a new call.
  it("refreshes from the button beside the heading, and the figures update", () => {
    state.usage = {
      updatedAt: Date.now(),
      providers: [
        snapshot({
          windows: [{ label: "5-hour limit", usedPercent: 40 }],
          stale: true,
          refreshIssue: { message: "Temporary error", observedAt: Date.now() },
        }),
      ],
    };
    const refetch = vi.fn(() => {
      state.usage = { updatedAt: Date.now(), providers: [snapshot({ windows: [{ label: "5-hour limit", usedPercent: 55 }] })] };
    });
    state.refetch = refetch;
    const view = renderModal(PROFILE_ID);
    expect(screen.getByText(/Last known figures/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
    view.rerender(modal(PROFILE_ID));

    expect(refetch).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("meter", { name: /5-hour limit: 55% used/ })).toHaveAttribute("aria-valuenow", "55");
    expect(screen.queryByText(/Last known figures/)).not.toBeInTheDocument();
  });

  it("shows busy, and takes no second press, while a read is in flight", () => {
    state.usage = { updatedAt: Date.now(), providers: [snapshot({ windows: [{ label: "5-hour limit", usedPercent: 40 }] })] };
    state.refreshing = true;
    renderModal(PROFILE_ID);

    const button = screen.getByRole("button", { name: "Refresh usage" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
  });

  it("keeps the last known figures line, with the runtime's reason, when the refresh fails", () => {
    state.usage = { updatedAt: Date.now(), providers: [snapshot({ windows: [{ label: "5-hour limit", usedPercent: 40 }] })] };
    state.refetch = () => {
      state.usage = {
        updatedAt: Date.now(),
        providers: [
          snapshot({
            windows: [{ label: "5-hour limit", usedPercent: 40 }],
            stale: true,
            refreshIssue: { message: "The provider rate-limited the read.", observedAt: Date.now() },
          }),
        ],
      };
    };
    const view = renderModal(PROFILE_ID);

    fireEvent.click(screen.getByRole("button", { name: "Refresh usage" }));
    view.rerender(modal(PROFILE_ID));

    expect(
      screen.getByText("Last known figures: the latest refresh did not get through (The provider rate-limited the read)."),
    ).toBeInTheDocument();
  });

  it("offers no refresh for an account with no usage to show", () => {
    state.usage = { updatedAt: Date.now(), providers: [snapshot({})] };
    renderModal(PROFILE_ID);

    expect(screen.queryByRole("button", { name: "Refresh usage" })).not.toBeInTheDocument();
  });
});

// Frank, 2026-11-14: "add some minor subtitle to account so it balances out
// with the panel on the left". Every heading carries one quiet line, so the two
// columns' headings are the same height and their first cards start level.
describe("provider detail: a quiet line under every heading", () => {
  it("gives each facts-column section a line under its heading", () => {
    state.usage = { updatedAt: Date.now(), providers: [snapshot({ windows: [{ label: "5-hour limit", usedPercent: 40 }] })] };
    renderModal(PROFILE_ID);

    expect(screen.getByText("How much of each allowance is used.")).toBeInTheDocument();
    expect(screen.getByText("Who this sign-in belongs to.")).toBeInTheDocument();
    const facts = document.querySelector('[data-provider-detail-column="facts"]') as HTMLElement;
    for (const heading of Array.from(facts.querySelectorAll("h3"))) {
      expect(heading.parentElement?.parentElement?.querySelector("p")?.textContent, heading.textContent ?? "").toBeTruthy();
    }
  });

  it("says what a key's credential card holds", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai"
        title="OpenAI"
        credential={{ authType: "API key", keyPreview: "sk-proj-...f3Qa", source: "Saved profile" }}
      />,
    );
    expect(screen.getByText("The key and where it came from.")).toBeInTheDocument();
  });
});
