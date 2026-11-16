/**
 * The provider account detail modal, opened from the real Accounts page (`ProvidersSection`) over a fake gateway:
 * a Claude Max sign-in named "Work", a ChatGPT Plus sign-in, an OpenAI API key, a SuperGrok sign-in and a keyless
 * Ollama endpoint, each with the usage, Used for answer and catalogue notes a live instance would send. Nothing here
 * ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-provider-detail.html`. `gallery-provider-detail.shoot.mjs` opens each account's details and
 * shoots them. `theme=dark` applies the app's theme class.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { ProvidersSection } from "../src/components/settings/ProvidersSection";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const NOW = Date.now();
const HOUR = 3_600_000;

const PLAN = "in_your_plan";
const EXTRA = "plan_can_cost_extra";
const KEY = "pay_per_use";

// What each stored account serves and how each use bills, as `providers.usedFor` answers it.
const USES: Record<string, Array<[kind: string, phrase: string]>> = {
  "anthropic:max": [["chat", PLAN], ["image-description", PLAN], ["pdf-reading", PLAN]],
  "openai-codex:plus": [["chat", PLAN], ["image-generation", EXTRA], ["image-description", PLAN], ["pdf-reading", PLAN]],
  "openai:default": [["chat", KEY], ["image-generation", KEY], ["transcription", KEY], ["spoken-replies", KEY], ["embedding", KEY]],
  "xai:supergrok": [["chat", PLAN], ["image-description", PLAN]],
};

// The catalogue's own link sets (runtime/src/catalog/models/*.jsonc): Claude's is the longest, ChatGPT's leaves an odd
// link on the About card's last row of pages.
const ANTHROPIC_LINKS = {
  models: "https://platform.claude.com/docs/en/models/overview",
  pricing: "https://platform.claude.com/docs/en/about-claude/pricing",
  deprecations: "https://platform.claude.com/docs/en/about-claude/model-deprecations",
  changelog: "https://platform.claude.com/docs/en/release-notes/overview",
  docs: "https://platform.claude.com/docs/en/api/overview",
  status: "https://status.claude.com/",
  keys: "https://platform.claude.com/settings/keys",
  terms: "https://www.anthropic.com/legal/commercial-terms",
  dataUse: "https://platform.claude.com/docs/en/manage-claude/api-and-data-retention",
  subscriptionTerms: "https://www.anthropic.com/legal/consumer-terms",
  subscriptionDataUse: "https://privacy.claude.com/en/articles/10023580-is-my-data-used-for-model-training",
};
const CHATGPT_LINKS = {
  models: "https://learn.chatgpt.com/docs/models",
  pricing: "https://learn.chatgpt.com/docs/pricing",
  deprecations: "https://learn.chatgpt.com/docs/models#deprecated-codex-models",
  changelog: "https://learn.chatgpt.com/docs/changelog",
  docs: "https://learn.chatgpt.com/docs",
  status: "https://status.openai.com/",
  terms: "https://openai.com/policies/row-terms-of-use/",
  dataUse: "https://help.openai.com/en/articles/5722486-how-your-data-is-used-to-improve-model-performance",
};
const OPENAI_LINKS = {
  status: "https://status.openai.com/",
  models: "https://platform.openai.com/docs/models",
  pricing: "https://openai.com/api/pricing/",
  keys: "https://platform.openai.com/api-keys",
  terms: "https://openai.com/policies/terms-of-use/",
};

const PROVIDERS: Array<{ id: string; customName?: string } & Record<string, unknown>> = [
  {
    id: "anthropic:max",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    customName: "Work",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    account: {
      provider: "anthropic",
      profileSource: "oauth",
      email: "frank@example.com",
      name: "Alex Morgan",
      planLabel: "Claude Max",
      orgName: "Frank's Organisation",
      rateTier: "default_claude_max_5x",
      accountId: "4f6b2c1e-9a3d-4e8b-b1f2-7c0d5e6a9b81",
      fetchedAt: NOW - 6 * 60_000,
      details: {
        subscriptionStatus: "active",
        createdAt: "2024-03-02T10:00:00Z",
        organizationType: "claude_max",
        organizationUuid: "0d3a9e2f-61c4-4b7a-9f2e-8a1b3c5d7e90",
        hasExtraUsageEnabled: false,
        billingType: "stripe_subscription",
        application: "claude",
      },
    },
    catalogueAccount: {
      plan: "oauth",
      termsNote: "Consumer terms apply to a Claude sign-in: Anthropic may use chats to improve its models unless you opt out.",
      billingNote: "A Claude Pro or Max sign-in uses your plan's usage limits, shared with Claude. An API key is billed per token at standard API rates.",
    },
    catalogueLinks: ANTHROPIC_LINKS,
  },
  {
    id: "openai-codex:plus",
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    account: {
      provider: "openai-codex",
      profileSource: "oauth",
      email: "frank@example.com",
      planLabel: "ChatGPT Plus",
      accountId: "b7d1e0f4-2c3a-4d5e-8f60-1a2b3c4d5e6f",
      fetchedAt: NOW - 12 * 60_000,
      details: { planType: "plus", emailVerified: true, userId: "user-8XkP2mQ4rT6vW9yZ", computeResidency: "us" },
    },
    catalogueAccount: {
      plan: "always",
      billingNote: "Usage draws on your ChatGPT plan's Codex usage limits. Past them, Plus and Pro can buy credits to keep working.",
    },
    catalogueLinks: CHATGPT_LINKS,
  },
  {
    id: "openai:default",
    provider: "openai",
    source: "profile",
    type: "api_key",
    preview: "sk-proj-…f3Qa",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "api",
    catalogueAccount: {
      termsNote: "API terms apply: OpenAI does not train on API data by default and keeps it for up to 30 days.",
      billingNote: "Billed per token against your OpenAI API credits.",
    },
    catalogueLinks: OPENAI_LINKS,
  },
  {
    id: "xai:supergrok",
    provider: "xai",
    source: "profile",
    type: "oauth",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    account: { provider: "xai", profileSource: "oauth", email: "frank@example.com", planLabel: "SuperGrok", fetchedAt: NOW - 30 * 60_000 },
    catalogueAccount: {
      plan: "oauth",
      billingNote: "A SuperGrok or X Premium+ sign-in uses your subscription. An API key is billed per token against your xAI API credits.",
    },
  },
];

const USAGE = {
  updatedAt: NOW,
  providers: [
    {
      provider: "anthropic",
      displayName: "Claude",
      profileId: "anthropic:max",
      windows: [
        { label: "5-hour limit", usedPercent: 34, resetAt: NOW + 2 * HOUR + 20 * 60_000 },
        { label: "Weekly limit", usedPercent: 61, resetAt: NOW + 3 * 24 * HOUR },
        { label: "Weekly limit (Opus)", usedPercent: 88, resetAt: NOW + 3 * 24 * HOUR },
      ],
    },
    {
      provider: "openai-codex",
      displayName: "ChatGPT",
      profileId: "openai-codex:plus",
      windows: [
        { label: "5-hour limit", usedPercent: 18, resetAt: NOW + 4 * HOUR },
        { label: "Weekly limit", usedPercent: 47, resetAt: NOW + 5 * 24 * HOUR },
      ],
      extraUsage: { enabled: true, canServe: true, usedPercent: 21, usedCredits: 4.2, monthlyLimit: 20, currency: "USD" },
    },
  ],
};

function usedFor(profileId: string) {
  return {
    profileId,
    stepOpen: false,
    rows: (USES[profileId] ?? []).map(([kind, phrase]) => ({
      kind,
      place: "routable",
      routable: true,
      phrase,
      canBill: phrase !== PLAN,
      decidedBy: "nothing",
    })),
  };
}

function answer(method: string, request: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return { providers: PROVIDERS, accountOrder: {} };
    case "providers.usedFor":
      return usedFor(typeof request.profileId === "string" ? request.profileId : "");
    case "providers.setAccountName": {
      const row = PROVIDERS.find((entry) => entry.id === request.profileId);
      if (row) row.customName = typeof request.name === "string" ? request.name : undefined;
      return { ok: true };
    }
    case "config.get":
      // A keyless local endpoint: listed from the config, with no account and no Used for answer.
      return {
        config: {
          models: { providers: { ollama: { baseUrl: "http://127.0.0.1:11434", api: "ollama", models: [{ id: "llama3.2" }] } } },
        },
      };
    case "models.purposes":
      return { revision: 1, purposes: {} };
    case "usage.status":
      return USAGE;
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> => {
  const own = answer(method, request ?? {});
  return own === undefined ? shellRequest(method, request ?? {}) : ({ type: "res", id: method, ok: true, payload: own } as ResponseFrame);
}) as GatewayClient["request"];

function Page() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);
  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Inline styles for the frame: dev-cards is outside tailwind's content globs. */}
      <div data-gallery-page="providers" style={{ maxWidth: 760, margin: "0 auto", padding: "24px 16px" }}>
        <ProvidersSection />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <SiteAssistProvider>
        <TooltipProvider>
          <MemoryRouter initialEntries={["/admin/accounts"]}>
            <Page />
          </MemoryRouter>
        </TooltipProvider>
      </SiteAssistProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);
