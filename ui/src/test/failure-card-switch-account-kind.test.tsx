/** @vitest-environment jsdom */

// A failed run's card offers "Switch model" chips, one per other provider. Each
// chip says what kind of account it would switch to ("API", "Subscription" or
// "Included"), so an escape from a failed model never lands on an API key
// unseen. Fixture providers and models only.

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, fixtureProviderAccount } from "@/test/helpers/models";

const METERED = fixtureModel("api-flagship");
const ALWAYS = fixtureModel("always-default");

const state = vi.hoisted(() => ({
  gateway: {
    status: "disconnected",
    request: vi.fn(),
    on: vi.fn(() => vi.fn()),
    onStatus: vi.fn(() => vi.fn()),
  },
  models: [] as unknown[],
  providers: [] as unknown[],
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
  useConnectedModels: () => ({ models: state.models, providers: state.providers, loading: false }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { ChatModelProvider } from "@/contexts/ChatModelContext";

function row(provider: string) {
  const account = fixtureProviderAccount(provider);
  return {
    provider,
    source: "profile",
    type: "api_key",
    ...(account ? { catalogueAccount: account } : {}),
    catalogueBilling: account?.plan === "always" ? { perToken: false, plan: true } : { perToken: true, plan: false },
  };
}

afterEach(() => cleanup());

describe("the failure card's Switch model chips", () => {
  it("name each target's account kind", () => {
    state.models = [METERED, ALWAYS];
    state.providers = [row(METERED.provider), row(ALWAYS.provider)];
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </ChatModelProvider>
      </MemoryRouter>,
    );
    const chip = (name: string) => screen.getByTitle(`Switch to ${name}`);
    expect(chip(METERED.name).querySelector("[data-account-kind]")?.textContent).toBe("API");
    expect(chip(ALWAYS.name).querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
  });
});
