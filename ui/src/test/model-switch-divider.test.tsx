import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModelSwitchDivider } from "@/components/chat/ModelSwitchDivider";
import { extractSeedMeta, mapRawChatMessages } from "@/lib/message-converter";
import { fixtureModel } from "@/test/helpers/models";

const MODEL = fixtureModel("api-flagship").id;

const cached = vi.hoisted(() => ({ accounts: null as null | { catalogueAccounts?: Record<string, unknown> } }));

vi.mock("@/gateway/providerAccounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerAccounts")>()),
  getCachedProviderAccounts: () => cached.accounts,
}));

beforeEach(() => {
  cached.accounts = null;
});

describe("ModelSwitchDivider", () => {
  it("shows the provider account type between the model and effort", () => {
    const { container } = render(
      <ModelSwitchDivider
        provider="anthropic"
        modelId={MODEL}
        credentialType="api-key"
        thinkingLevel="high"
      />,
    );

    expect(container.textContent).toBe(
      `Switched to ${MODEL} · Anthropic API · High`,
    );
    expect(container.firstElementChild?.getAttribute("title")).toBe(
      `anthropic/${MODEL} · Anthropic API · effort: High`,
    );
  });

  it("calls a sign-in a subscription when the provider's catalogue block says a sign-in is a plan", () => {
    // The header's account read holds each provider's block; the divider asks
    // it rather than a list of providers of its own.
    cached.accounts = { catalogueAccounts: { anthropic: { billingNote: "Sign-in billing.", plan: "oauth" } } };
    const { container } = render(
      <ModelSwitchDivider provider="anthropic" modelId="model-a" credentialType="oauth" />,
    );
    expect(container.textContent).toBe("Switched to model-a · Claude subscription");

    cached.accounts = null;
    const { container: unknown } = render(
      <ModelSwitchDivider provider="anthropic" modelId="model-a" credentialType="oauth" />,
    );
    expect(unknown.textContent).toBe("Switched to model-a · Claude OAuth");
  });

  it.each([
    ["agent", "by the agent"],
    ["auto", "chosen by Auto"],
  ] as const)("names who chose the model when it was not the operator: %s", (initiatedBy, words) => {
    const { container } = render(<ModelSwitchDivider modelId="model-a" thinkingLevel="high" initiatedBy={initiatedBy} />);
    expect(container.textContent).toBe(`Switched to model-a · High · ${words}`);
    expect(container.firstElementChild?.getAttribute("title")).toBe(`model-a · effort: High · ${words}`);
  });

  it("shows Subscription (not API) when a router subscription account served the turn over an api-key transport", () => {
    const raw = {
      role: "system",
      content: [{ type: "text", text: `Switched to ${MODEL} · effort high` }],
      timestamp: 1000,
      __playerOne: {
        kind: "model_change",
        provider: "anthropic",
        modelId: MODEL,
        credentialType: "api-key",
        accountKind: "subscription",
        thinkingLevel: "high",
      },
    };
    const [mapped] = mapRawChatMessages([raw]);
    expect(mapped?.modelChange).toMatchObject({
      provider: "anthropic",
      modelId: MODEL,
      credentialType: "api-key",
      accountKind: "subscription",
      thinkingLevel: "high",
    });
    expect(extractSeedMeta(raw).modelChange).toMatchObject({
      provider: "anthropic",
      modelId: MODEL,
      credentialType: "api-key",
      accountKind: "subscription",
      thinkingLevel: "high",
    });

    const { container } = render(
      <ModelSwitchDivider
        provider="anthropic"
        modelId={MODEL}
        credentialType="api-key"
        accountKind="subscription"
        thinkingLevel="high"
      />,
    );
    expect(container.textContent).toBe(`Switched to ${MODEL} · Claude subscription · High`);
    expect(container.textContent).not.toContain("API");
  });

  it("only zoom-bounces squiggles when the entrance is marked as fresh", () => {
    const { container, rerender } = render(
      <ModelSwitchDivider modelId="model-a" />,
    );

    const animationStates = () => [...container.querySelectorAll("svg")]
      .map((squiggle) => squiggle.classList.contains("squiggle-zoom-in"));
    expect(animationStates()).toEqual([false, false]);

    rerender(<ModelSwitchDivider modelId="model-a" animateEntrance />);

    expect(animationStates()).toEqual([true, true]);
  });
});
