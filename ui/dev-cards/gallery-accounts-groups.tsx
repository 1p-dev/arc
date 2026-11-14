/**
 * The Accounts page with a group followed by lone rows: several Claude sign-ins (a group, with its header, the dotted
 * chain between its rows and its Used for line once), a ChatGPT sign-in, a SuperGrok sign-in and an xAI API key (two
 * rows of their own, not xAI's group) and an OpenAI key. The page title carries the count, as the Settings page
 * draws it. Nothing here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-accounts-groups.html`. `gallery-accounts-groups.shoot.mjs` shoots it. `theme=dark` applies the
 * app's theme class.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Plug } from "lucide-react";
import "../src/index.css";
import PageHeader from "../src/components/PageHeader";
import { ProvidersSection } from "../src/components/settings/ProvidersSection";
import { ProviderAddButton, ProviderAddTriggerProvider, useAccountCount } from "../src/components/settings/provider-add-trigger";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const NOW = Date.now();
const PLAN = "in_your_plan";

const claude = (id: string, customName: string, email: string, planLabel: string) => ({
  id: `anthropic:${id}`,
  provider: "anthropic",
  source: "profile",
  type: "oauth",
  customName,
  providerSwitchedOff: false,
  routable: true,
  accountKind: "subscription",
  accountPlan: true,
  account: { provider: "anthropic", profileSource: "oauth", email, planLabel, fetchedAt: NOW - 6 * 60_000 },
  catalogueAccount: { plan: "oauth" },
});

const PROVIDERS: Array<{ id: string } & Record<string, unknown>> = [
  claude("d1", "D1", "d1@example.com", "Claude Pro"),
  claude("d2", "D2", "d2@example.com", "Max 20x"),
  claude("d3", "D3", "d3@example.com", "Claude Pro"),
  {
    id: "openai-codex:sent",
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    customName: "SENT",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    account: { provider: "openai-codex", profileSource: "oauth", email: "sent@example.com", planLabel: "ChatGPT Plus", fetchedAt: NOW },
    catalogueAccount: { plan: "always" },
  },
  {
    id: "xai:me",
    provider: "xai",
    source: "profile",
    type: "oauth",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    account: { provider: "xai", profileSource: "oauth", email: "me@example.com", planLabel: "SuperGrok", fetchedAt: NOW },
    catalogueAccount: { plan: "oauth" },
  },
  { id: "xai:default", provider: "xai", source: "profile", type: "api_key", preview: "xai-…9aQ2", providerSwitchedOff: false, routable: true, accountKind: "api" },
  { id: "openai:g1", provider: "openai", source: "profile", type: "api_key", customName: "G1", preview: "sk-proj-…f3Qa", providerSwitchedOff: false, routable: true, accountKind: "api" },
];

const USES: Record<string, Array<[kind: string, phrase: string, routable?: boolean]>> = {
  "anthropic:d1": [["chat", PLAN], ["image-description", PLAN], ["pdf-reading", PLAN]],
  "anthropic:d2": [["chat", PLAN], ["image-description", PLAN], ["pdf-reading", PLAN]],
  "anthropic:d3": [["chat", PLAN], ["image-description", PLAN], ["pdf-reading", PLAN, false]],
  "openai-codex:sent": [["chat", PLAN], ["image-generation", "plan_can_cost_extra"], ["pdf-reading", PLAN]],
  "xai:me": [["chat", PLAN], ["image-description", PLAN]],
  "xai:default": [["chat", "pay_per_use", false], ["image-generation", "pay_per_use", false]],
  "openai:g1": [["chat", "pay_per_use", false], ["embedding", "pay_per_use", true]],
};

function usedFor(profileId: string) {
  return {
    profileId,
    stepOpen: false,
    rows: (USES[profileId] ?? []).map(([kind, phrase, routable = true]) => ({
      kind,
      place: routable ? "routable" : "not_routable",
      routable,
      phrase,
      canBill: phrase !== PLAN,
      decidedBy: "nothing",
    })),
  };
}

// The orders the operator writes, kept here so a drag that lands is the order the next read shows.
let providerOrder = ["anthropic", "openai-codex", "xai", "openai"];
const accountOrder: Record<string, string[]> = {};

function answer(method: string, request: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return { providers: PROVIDERS, accountOrder };
    case "routing.get":
      return { table: { providerOrder, rules: [], lists: [] } };
    case "routing.set": {
      const table = request.table as { providerOrder?: string[] } | undefined;
      if (table?.providerOrder) providerOrder = table.providerOrder;
      return { ok: true };
    }
    case "providers.setAccountOrder": {
      accountOrder[String(request.provider)] = request.order as string[];
      return { ok: true };
    }
    case "providers.usedFor":
      return usedFor(typeof request.profileId === "string" ? request.profileId : "");
    case "providers.setAccountName": {
      const row = PROVIDERS.find((entry) => entry.id === request.profileId);
      if (row) row.customName = typeof request.name === "string" ? request.name : undefined;
      return { ok: true };
    }
    case "config.get":
      return { config: {} };
    case "models.purposes":
      return { revision: 1, purposes: {} };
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

/** The Settings page's header on the Accounts page: the title with the count in brackets, and the Add button. */
function Header() {
  const count = useAccountCount();
  return (
    <PageHeader
      icon={Plug}
      title={count === null ? "Accounts" : `Accounts (${count})`}
      description="Connect an account with each AI provider and choose what it is used for."
      actions={<ProviderAddButton />}
    />
  );
}

function Page() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);
  return (
    <div className="min-h-screen bg-background text-foreground">
      <div data-gallery-page="accounts-groups" style={{ maxWidth: 760, margin: "0 auto", padding: "24px 16px" }}>
        <ProviderAddTriggerProvider>
          <div style={{ marginBottom: 20 }}>
            <Header />
          </div>
          <ProvidersSection />
        </ProviderAddTriggerProvider>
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
