import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { billingCostLabel, servedBillingNote } from "@/lib/billingPhrase";
import { sameModelServedVia } from "@/lib/provider-display";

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

describe("billingCostLabel", () => {
  // The chip's note follows the account's billing phrase as the runtime sends it: an operator's Free or Flat rate,
  // or a plan, never reads as Pay per use.
  it("names only a use that can add to a bill", () => {
    expect(billingCostLabel("pay_per_use")).toBe("Pay per use");
    expect(billingCostLabel("plan_can_cost_extra")).toBe("Plan, can cost extra");
    for (const quiet of ["in_your_plan", "included", "free", undefined, "unknown-phrase"]) {
      expect(billingCostLabel(quiet)).toBeUndefined();
    }
  });
});

describe("sameModelServedVia", () => {
  it("names the provider only for the same model on another provider", () => {
    expect(sameModelServedVia("anthropic/claude-sonnet-5-5", "player-one-provider/claude-sonnet-5-5")).toBe(
      "Player One Provider",
    );
    expect(sameModelServedVia("anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5")).toBeUndefined();
    expect(sameModelServedVia("openai/gpt-5.6-luna", "openai-codex/gpt-5.6-terra")).toBeUndefined();
    expect(sameModelServedVia("", "player-one-provider/claude-sonnet-5-5")).toBeUndefined();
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

  it("names Player One Provider and adds Pay per use beside the reason", () => {
    card("player-one-provider");
    expect(screen.getByText("Fallen back to Claude Sonnet 5.5 via Player One Provider")).toBeInTheDocument();
    expect(screen.getByText("rate limit · Pay per use")).toBeInTheDocument();
  });

  it("adds nothing for the same provider's plan", () => {
    const { container } = card("anthropic");
    expect(container).not.toHaveTextContent("Pay per use");
    expect(container).not.toHaveTextContent(" via ");
  });
});
