/** @vitest-environment jsdom */

/**
 * The Providers page says what kind each connected account is, from the
 * account's own credential: "API" (an API key, billed per token by the
 * provider), "Subscription" (a plan or sign-in, not a pay-per-token key) or
 * "Included". Two accounts of one provider can differ: an Anthropic API key and
 * a Claude Max sign-in. The card's name no longer carries the word, since
 * "Claude Subscription" named an API-key account a subscription.
 */

import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] })),
      setTable: vi.fn(async () => undefined),
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/setup/ProviderSetupScreen", () => ({ ProviderSetupScreen: () => null }));
vi.mock("@/components/setup/ProviderHelpVideo", () => ({ ProviderHelpVideo: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ProviderDetailModal", () => ({ ProviderDetailModal: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

// Anthropic's catalogue shape: a sign-in is the plan, an API key is per token.
const SIGN_IN_IS_PLAN = {
  catalogueAccount: { plan: "oauth" },
  catalogueBilling: { perToken: true, plan: true },
};

beforeEach(() => {
  state.request.mockReset();
  state.request.mockImplementation(async (method: string) => {
    if (method === "onboard.status") {
      return {
        ok: true,
        payload: {
          providers: [
            { id: "anthropic:work", provider: "anthropic", source: "profile", type: "api_key", ...SIGN_IN_IS_PLAN },
            { id: "anthropic:max", provider: "anthropic", source: "profile", type: "oauth", ...SIGN_IN_IS_PLAN },
            // Providers the catalogue has no file for: an API key is API, a sign-in and a keyless endpoint say nothing.
            { id: "moonshot-kimi-api:default", provider: "moonshot-kimi-api", source: "profile", type: "api_key" },
            { id: "self-hosted:default", provider: "self-hosted", source: "profile", type: "oauth" },
            { id: "local-llm:config", provider: "local-llm", source: "config", type: "api_key", keyless: true },
          ],
          accountOrder: { anthropic: ["anthropic:work", "anthropic:max"] },
        },
      };
    }
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "routing.flagships") return { ok: true, payload: { flagships: {} } };
    return { ok: true, payload: {} };
  });
});

describe("the Providers page's account cards", () => {
  it("label each account from its own credential, and keep the kind out of the name", async () => {
    render(<ProvidersSection />);
    await waitFor(() => expect(screen.getAllByTitle("View provider details")).toHaveLength(5));
    const cards = screen.getAllByTitle("View provider details");
    const kinds = cards.map((card) => card.querySelector("[data-account-kind]")?.textContent ?? null);
    expect(kinds).toEqual(["API", "Subscription", "API", null, null]);
    // The API-key account is "Claude", not "Claude Subscription".
    expect(cards[0]?.textContent).toContain("Claude");
    expect(cards[0]?.textContent).not.toContain("Claude Subscription");
  });
});

describe("what each connected provider offers", () => {
  it("is listed once for a provider, from its catalogue kinds, and not at all for a provider with none", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              { id: "anthropic:work", provider: "anthropic", source: "profile", type: "api_key", catalogueKinds: ["chat"] },
              { id: "anthropic:max", provider: "anthropic", source: "profile", type: "oauth", catalogueKinds: ["chat"] },
              // A kind this build cannot name is left out; the rest keep the page's order.
              {
                id: "voyage:default",
                provider: "voyage",
                source: "profile",
                type: "api_key",
                catalogueKinds: ["no-such-kind", "embedding"],
              },
              // A sign-in serves chat on its plan: the other kinds need an API key on the same provider.
              {
                id: "xai:default",
                provider: "xai",
                source: "profile",
                type: "oauth",
                catalogueKinds: ["chat", "image-generation", "web-search"],
              },
              { id: "self-hosted:default", provider: "self-hosted", source: "profile", type: "api_key" },
            ],
            accountOrder: { anthropic: ["anthropic:work", "anthropic:max"] },
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "routing.flagships") return { ok: true, payload: { flagships: {} } };
      return { ok: true, payload: {} };
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(screen.getAllByTitle("View provider details")).toHaveLength(5));
    const lines = [...document.querySelectorAll("[data-provider-offers]")].map((line) => line.textContent);
    // Anthropic's two accounts share one line, at the provider's header; a single account says
    // what it serves in the row's own line, which is not repeated as an offer.
    expect(lines).toEqual(["Offers: Chat"]);
    expect(screen.getAllByText(/^Serves /).map((line) => line.textContent)).toEqual([
      "Serves chat.",
      "Serves chat.",
      "Serves embeddings.",
      "Serves chat.",
      "Serves chat.",
    ]);
  });
});
