/** @vitest-environment jsdom */

/**
 * The Accounts page says what kind each connected account is, from the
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

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-routing-row]")];

describe("the Accounts page's account rows", () => {
  it("label each account from its own credential, and keep the kind out of the name", async () => {
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(5));
    const kinds = rows().map((row) => row.querySelector("[data-account-kind]")?.textContent ?? null);
    expect(kinds).toEqual(["API", "Subscription", "API", null, null]);
    // A key with no name or email reads as its provider, and the kind is the tag beside it, not a word in the name.
    expect(rows()[0]?.querySelector("[data-rename-account]")?.textContent).toBe("Claude");
    expect(rows()[0]?.textContent).not.toContain("Claude Subscription");
    expect(rows()[0]?.textContent).not.toContain("Claude API key");
  });
});

describe("the runtime's own answer for an account's kind", () => {
  it("is the tag a row draws, for a sign-in whose catalogue facts did not come with it as for any other", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              { id: "anthropic:max", provider: "anthropic", source: "profile", type: "oauth", ...SIGN_IN_IS_PLAN, accountKind: "subscription" },
              { id: "openai-codex:plus", provider: "openai-codex", source: "profile", type: "oauth", accountKind: "subscription" },
              { id: "openai:default", provider: "openai", source: "profile", type: "api_key", accountKind: "api" },
            ],
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      return { ok: true, payload: {} };
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    const kinds = rows().map((row) => row.querySelector("[data-account-kind]")?.textContent ?? null);
    expect(kinds).toEqual(["Subscription", "Subscription", "API"]);
  });
});

describe("what each account is used for", () => {
  it("is never worked out on the page from what its provider offers: with no answer from the runtime, no kind is drawn", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              { id: "anthropic:max", provider: "anthropic", source: "profile", type: "oauth", catalogueKinds: ["chat"] },
              {
                id: "voyage:default",
                provider: "voyage",
                source: "profile",
                type: "api_key",
                catalogueKinds: ["embedding"],
              },
            ],
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "providers.usedFor") return { ok: false, error: { message: "unavailable" } };
      return { ok: true, payload: {} };
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(document.querySelector("[data-used-for]")).toBeNull();
    expect(document.querySelector("[data-provider-offers]")).toBeNull();
    expect(screen.queryByText(/^Serves /)).toBeNull();
    // Nor does the top line claim nothing bills without the runtime's answer.
    expect(document.querySelector("[data-bill-line]")).toBeNull();
  });
});
