/** @vitest-environment jsdom */

/** The account window's "Limit resets" section, through the real window over a stand-in usage reading. */

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ providers: [] as Array<Record<string, unknown>> }));

vi.mock("@/gateway/jobsApi", () => ({
  useProviderUsage: () => ({
    data: { updatedAt: Date.now(), providers: state.providers },
    loading: false,
    refreshing: false,
    error: null,
    refetch: () => {},
  }),
}));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));

import { ProviderDetailModal } from "@/components/ProviderDetailModal";

const PROFILE = "northwind:studio";
const DAY = 24 * 3_600_000;
const reset = (extra: Record<string, unknown> = {}) => ({
  id: "r1",
  label: "One-time reset",
  left: 1,
  refills: ["5h", "Week"],
  usableNow: true,
  expiresAt: Date.now() + 19 * DAY,
  ...extra,
});

function open(limitResets: unknown, snapshot: Record<string, unknown> = {}) {
  state.providers = [
    {
      provider: "northwind",
      displayName: "Northwind",
      profileId: PROFILE,
      windows: [
        { label: "5h", usedPercent: 62, resetAt: Date.now() + DAY / 12 },
        { label: "Week", usedPercent: 100, resetAt: Date.now() + 4 * DAY },
      ],
      limitResets,
      ...snapshot,
    },
  ];
  render(
    <ProviderDetailModal
      open
      onOpenChange={() => {}}
      providerId="northwind"
      profileId={PROFILE}
      title="Northwind"
      account={{
        provider: "northwind",
        profileId: PROFILE,
        profileSource: "oauth",
        email: "studio@example.com",
        fetchedAt: 1,
      }}
    />,
  );
  return document.querySelector<HTMLElement>("[data-limit-resets]");
}

describe("the account window's limit resets", () => {
  beforeEach(() => {
    state.providers = [];
  });
  afterEach(cleanup);

  it("stands under Usage, with the reset's name, what it refills, its expiry and the account's own refill", () => {
    const card = open({ count: 1, use: "arc", resets: [reset()] })!;
    const headings = Array.from(
      document.querySelectorAll('[data-provider-detail-column="facts"] h3'),
      (h) => h.textContent,
    );
    expect(headings.slice(0, 2)).toEqual(["Usage", "Limit resets"]);
    expect(screen.getByText("A one-off from Northwind that refills this account now.")).toBeInTheDocument();
    expect(within(card).getByText("One-time reset")).toBeInTheDocument();
    expect(within(card).getByText("Refills 5-hour and week")).toBeInTheDocument();
    expect(within(card).getByText(/^Expires /)).toBeInTheDocument();
    expect(within(card).getByText(/^Without it, the week refills by itself on /)).toBeInTheDocument();
  });

  it("lists several, soonest expiry first, one with no expiry date, and counts those with no details", () => {
    const card = open({
      count: 4,
      use: "arc",
      resets: [
        reset({ id: "c", label: undefined, expiresAt: undefined }),
        reset({ id: "b", expiresAt: Date.now() + 40 * DAY }),
        reset({ id: "a" }),
      ],
    })!;
    expect(screen.getByText("One-offs from Northwind that refill this account now.")).toBeInTheDocument();
    expect(
      Array.from(card.querySelectorAll("[data-limit-reset]"), (row) => row.getAttribute("data-limit-reset")),
    ).toEqual(["a", "b", "c"]);
    expect(within(card).getByText("Limit reset")).toBeInTheDocument();
    expect(within(card).getByText("No expiry date")).toBeInTheDocument();
    expect(within(card).getByText("1 more, with no details from Northwind.")).toBeInTheDocument();
  });

  it("says why one can't be used yet, once, and leaves out the refill line", () => {
    const card = open({ count: 1, use: "arc", resets: [reset({ usableNow: false, reason: "not_at_limit" })] })!;
    expect(card.querySelectorAll("[data-limit-reset-why]")).toHaveLength(1);
    expect(card).toHaveTextContent(
      "Not usable yet: this account isn't at a limit. Northwind allows it once a limit is full.",
    );
    expect(card).not.toHaveTextContent("Without it");
  });

  it.each([
    ["the provider doesn't say which limits it refills", []],
    ["it doesn't refill the full limit", ["5h"]],
  ])("leaves out the refill line when %s", (_name, refills) => {
    const card = open({ count: 1, use: "arc", resets: [reset({ refills })] })!;
    expect(within(card).getByText("One-time reset")).toBeInTheDocument();
    expect(card).not.toHaveTextContent("Without it");
  });

  it("reads plainly for a reason it doesn't know", () => {
    expect(
      open({ count: 1, use: "arc", resets: [reset({ usableNow: false, reason: "brand_new" })] }),
    ).toHaveTextContent("Can't be used right now.");
  });

  it("gives the count and a safe link where only the provider's site can use it", () => {
    const card = open({ count: 1, use: "link", linkUrl: "https://example.com/settings/usage", resets: [reset()] })!;
    expect(within(card).getByText("1 reset available")).toBeInTheDocument();
    expect(card).toHaveTextContent("You use it on Northwind's own site.");
    const link = within(card).getByRole("link", { name: "Open example.com Settings, Usage" });
    expect(link).toHaveAttribute("href", "https://example.com/settings/usage");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("doesn't say it can't be used on their site when no reason is given", () => {
    const link = { count: 1, use: "link", linkUrl: "https://example.com/settings/usage" };
    expect(open({ ...link, resets: [reset({ usableNow: false })] })).not.toHaveTextContent("Can't be used");
    cleanup();
    expect(open({ ...link, resets: [reset({ usableNow: false, reason: "paused" })] })).toHaveTextContent(
      "Not usable now: Northwind has paused it.",
    );
  });

  it("gives the count and the link when no reset is listed", () => {
    const card = open({ count: 2, use: "link", linkUrl: "https://example.com/settings/usage", resets: [] })!;
    expect(within(card).getByText("2 resets available")).toBeInTheDocument();
    expect(card).toHaveTextContent("You use them on Northwind's own site.");
    expect(within(card).getByRole("link")).toBeInTheDocument();
  });

  it.each(["javascript:alert(1)", "http://example.com/", "https://user@example.com/", 7, undefined])(
    "draws no link for %s",
    (linkUrl) => {
      const card = open({ count: 1, use: "link", linkUrl, resets: [reset()] })!;
      expect(within(card).queryByRole("link")).toBeNull();
      expect(card).toHaveTextContent("1 reset available");
    },
  );

  it("has no button that can be pressed where Arc can't use one now", () => {
    for (const limitResets of [
      { count: 1, use: "arc", resets: [reset({ usableNow: false })] },
      { count: 1, use: "link", resets: [reset()] },
      { count: 2, use: "arc" },
    ]) {
      const buttons = within(open(limitResets)!).queryAllByRole("button");
      expect(buttons.filter((button) => !(button as HTMLButtonElement).disabled)).toEqual([]);
      cleanup();
    }
  });

  it.each([
    undefined,
    null,
    {},
    { count: 0, use: "arc", resets: [] },
    { count: 1, resets: [{ ...reset(), expiresAt: 1 }] },
  ])("draws no section for %j", (limitResets) => {
    expect(open(limitResets)).toBeNull();
    expect(screen.queryByText("Limit resets")).toBeNull();
  });

  it("shows nothing about resets for an account whose usage has none", () => {
    state.providers = [];
    open(undefined);
    expect(state.providers[0]).toHaveProperty("limitResets", undefined);
    expect(document.querySelector("[data-limit-resets], [data-limit-reset], [data-limit-reset-attempt]")).toBeNull();
    expect(document.body).not.toHaveTextContent(/limit reset/i);
    expect(screen.queryByRole("button", { name: /reset/i })).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("shows a reset on an account that has no meters", () => {
    expect(open({ count: 1, use: "arc", resets: [reset()] }, { windows: [] })).not.toBeNull();
  });

  it("draws nothing for another account's reset", () => {
    expect(open({ count: 1, use: "arc", resets: [reset()] }, { profileId: "northwind:other" })).toBeNull();
  });
});
