import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModelSwitchDivider } from "@/components/chat/ModelSwitchDivider";
import { extractSeedMeta, mapRawChatMessages } from "@/lib/message-converter";
import { fixtureModel } from "@/test/helpers/models";

const MODEL = fixtureModel("api-flagship").id;

const cached = vi.hoisted(() => ({
  accounts: null as null | { catalogueAccounts?: Record<string, unknown>; profiles?: Record<string, unknown> },
  /** The catalogue's rows, by `provider/id`. */
  models: {} as Record<string, { provider: string; id: string; name: string }>,
}));

vi.mock("@/monitors/hooks", () => ({
  useSingleModel: (provider: string | null, id: string | null) => cached.models[`${provider}/${id}`] ?? null,
}));

vi.mock("@/gateway/providerAccounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerAccounts")>()),
  getCachedProviderAccounts: () => cached.accounts,
}));

beforeEach(() => {
  cached.accounts = null;
  cached.models = {};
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

  describe("a switch to the free trial's model", () => {
    const TRIAL = "player-one-trial";
    const account = (id: string, accountKind: string) => ({ id, provider: TRIAL, type: "api_key", accountKind });

    it("names the model and its account as the model picker does, and never calls it an API", () => {
      cached.models = { [`${TRIAL}/player-one-ai`]: { provider: TRIAL, id: "player-one-ai", name: "Player One AI" } };
      const { container } = render(
        <ModelSwitchDivider provider={TRIAL} modelId="player-one-ai" credentialType="api-key" accountKind="included" thinkingLevel="off" />,
      );
      expect(container.textContent).toBe("Switched to Player One AI · Player One Trial · Included · Off");
      // The full ref stays in the hover title.
      expect(container.firstElementChild?.getAttribute("title")).toBe(
        "player-one-trial/player-one-ai · Player One Trial · Included · effort: Off",
      );
    });

    it("names the provider alone for a switch recorded without its account's kind, when its accounts all come with Player One now", () => {
      cached.accounts = { profiles: { a: account("a", "included") } };
      const { container } = render(<ModelSwitchDivider provider={TRIAL} modelId="player-one-ai" credentialType="api-key" />);
      expect(container.textContent).toBe("Switched to player-one-ai · Player One Trial");
    });

    it("never says Included for a switch that ran on an own key removed since, beside a plan's account", () => {
      const provider = "player-one-provider";
      cached.accounts = { profiles: { plan: { id: "plan", provider, type: "api_key", accountKind: "included" } } };
      const { container } = render(<ModelSwitchDivider provider={provider} modelId="model-a" credentialType="api-key" />);
      expect(container.textContent).toBe("Switched to model-a · Player One");
    });

    it("never says Included for a recorded switch while the provider also has an account that bills", () => {
      // A used-up plan hands the chat to the own key, on the same model, with no second divider.
      const provider = "player-one-provider";
      const row = (id: string, accountKind: string) => ({ id, provider, type: "api_key", accountKind });
      cached.accounts = { profiles: { plan: row("plan", "included"), own: row("own", "api") } };
      const { container } = render(
        <ModelSwitchDivider provider={provider} modelId="model-a" credentialType="api-key" accountKind="included" />,
      );
      expect(container.textContent).toBe("Switched to model-a · Player One");
      expect(container.firstElementChild?.getAttribute("title")).toBe("player-one-provider/model-a · Player One");
    });

    it("does not guess when the provider's accounts differ", () => {
      cached.accounts = { profiles: { a: account("a", "included"), b: account("b", "api") } };
      const { container } = render(<ModelSwitchDivider provider={TRIAL} modelId="player-one-ai" credentialType="api-key" />);
      expect(container.textContent).not.toContain("Included");
    });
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
