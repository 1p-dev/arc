import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

// A3: the Player One AI used-up card. The runtime ends the turn with its terminal card carrying two ways on:
// Connect your own AI (Accounts) and Buy a plan (the plan's buy page, else Accounts).

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
  useConnectedModels: () => ({ models: [] }),
}));

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => ({}),
  useChatModelSendRef: () => ({ current: vi.fn() }),
  useChatModelSessionKeyRef: () => ({ current: null }),
}));

function usedUp(buyHref: string) {
  return {
    reason: "rate_limit",
    provider: "player-one-provider",
    title: "Your free Player One AI is used up",
    message: "Connect your own AI to carry on now, or buy a plan.",
    action: { label: "Connect your own AI", path: "/admin/accounts" },
    links: [{ label: "Buy a plan", href: buyHref }],
    attempts: [
      {
        provider: "player-one-provider",
        model: "claude-haiku-5-5",
        error: "Your free Player One AI is used up.",
        reason: "rate_limit",
        code: "player_one_plan_used_up",
      },
    ],
    availableProviders: [],
  };
}

function renderCard(modelFailure: unknown) {
  render(
    <MemoryRouter>
      <SystemNoticeCard
        system={{ type: "rate-limit", severity: "warn", data: { modelFailure } }}
        text="⚠️ Your free Player One AI is used up. Connect your own AI to carry on now, or buy a plan."
      />
    </MemoryRouter>,
  );
}

describe("the Player One AI used-up card", () => {
  it("says it is used up and offers Connect your own AI and the plan's buy page, not Continue", () => {
    renderCard(usedUp("https://1p.dev/plans/buy"));

    expect(screen.getByText("Your free Player One AI is used up")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Connect your own AI" })).toHaveAttribute("href", "/admin/accounts");
    const buy = screen.getByRole("link", { name: "Buy a plan" });
    expect(buy).toHaveAttribute("href", "https://1p.dev/plans/buy");
    expect(buy).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
  });

  it("sends Buy a plan to Accounts when the plan has no buy page", () => {
    renderCard(usedUp("/admin/accounts"));

    expect(screen.getByRole("link", { name: "Buy a plan" })).toHaveAttribute("href", "/admin/accounts");
  });

  it("draws no link the card cannot trust", () => {
    renderCard(usedUp("javascript:alert(1)"));

    expect(screen.queryByRole("link", { name: "Buy a plan" })).not.toBeInTheDocument();
  });

  it("renders the paid-plan upgrade wording and Upgrade your plan button when buyUrl is present", () => {
    renderCard({
      ...usedUp("https://1p.dev/plans/upgrade"),
      title: "Your Player One plan allowance is used up",
      message: "Connect your own AI to carry on now, or upgrade your plan.",
      links: [{ label: "Upgrade your plan", href: "https://1p.dev/plans/upgrade" }],
    });

    expect(screen.getByText("Your Player One plan allowance is used up")).toBeInTheDocument();
    expect(screen.getByText("Connect your own AI to carry on now, or upgrade your plan.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Connect your own AI" })).toHaveAttribute("href", "/admin/accounts");
    const upgrade = screen.getByRole("link", { name: "Upgrade your plan" });
    expect(upgrade).toHaveAttribute("href", "https://1p.dev/plans/upgrade");
    expect(upgrade).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
  });

  it("renders the paid-plan wording with Buy a plan when no buyUrl is present", () => {
    renderCard({
      ...usedUp("/admin/accounts"),
      title: "Your Player One plan allowance is used up",
      message: "Connect your own AI to carry on now, or buy a plan.",
      links: [{ label: "Buy a plan", href: "/admin/accounts" }],
    });

    expect(screen.getByText("Your Player One plan allowance is used up")).toBeInTheDocument();
    expect(screen.getByText("Connect your own AI to carry on now, or buy a plan.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Buy a plan" })).toHaveAttribute("href", "/admin/accounts");
  });
});
