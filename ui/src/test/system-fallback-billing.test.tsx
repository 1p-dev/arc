import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { servedBillingNote } from "@/lib/billingPhrase";

// T-01ba3cb8b672: a turn that leaves a plan for an account that bills says so where the fallback is shown. A chat
// picked as Claude Sonnet 5.5 runs on the Anthropic plan, and when every plan account is out it lands on Player One
// Provider, which bills per use.

const CATALOGUE = [
  { provider: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", billing: "in_your_plan" },
  { provider: "player-one-provider", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", billing: "pay_per_use" },
];

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useConnectedModels: () => ({ models: CATALOGUE, allModels: CATALOGUE, loading: false }),
}));

const { SystemNoticeCard } = await import("@/components/assistant-ui/thread/cards");

describe("servedBillingNote", () => {
  it("names a use that can add to a bill, and nothing else", () => {
    expect(servedBillingNote("player-one-provider/claude-sonnet-5-5", CATALOGUE)).toBe("Pay per use");
    expect(servedBillingNote("anthropic/claude-sonnet-5-5", CATALOGUE)).toBeUndefined();
    expect(servedBillingNote("xai/grok-4.7", CATALOGUE)).toBeUndefined();
    expect(servedBillingNote("no-slash", CATALOGUE)).toBeUndefined();
  });
});

describe("the fallback card says when the served model bills per use", () => {
  function card(toProvider: string) {
    return render(
      <SystemNoticeCard
        system={{
          type: "model-fallback",
          severity: "warn",
          data: {
            fromProvider: "anthropic",
            fromModel: "claude-sonnet-5-5",
            toProvider,
            toModel: "claude-sonnet-5-5",
            reason: "rate limit",
          },
        }}
        text={`Model fell back from anthropic/claude-sonnet-5-5 to ${toProvider}/claude-sonnet-5-5 (rate limit).`}
      />,
    );
  }

  it("adds Pay per use beside the reason for Player One Provider", () => {
    card("player-one-provider");
    expect(screen.getByText("rate limit · Pay per use")).toBeInTheDocument();
  });

  it("adds nothing for a plan", () => {
    const { container } = card("anthropic");
    expect(container).not.toHaveTextContent("Pay per use");
  });
});
