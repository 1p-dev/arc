/**
 * Visual verification gallery for Two Player One extensions (T-1207 step 6):
 * - `?view=chooser`: Add an account chooser (Player One Provider listed, Player One Trial hidden).
 * - `?view=trial-window`: Account window for a signed-out Player One Trial account (opened via Accounts page).
 * - `?view=trial-reconnect`: Reconnecting a Player One Trial account (opens plans card, no key form).
 * - `?view=provider-window`: Account window for a Player One Provider key account (unchanged).
 * - `?view=provider-card`: Add an account -> Player One Provider (plans card; `&plans=no-source` shows Connect with a key).
 *
 * Every RPC is stubbed locally (never calls mai or any live plan check).
 */
/* eslint-disable react-refresh/only-export-components -- gallery page entry */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Plug } from "lucide-react";
import "../src/index.css";
import PageHeader from "../src/components/PageHeader";
import { AddAccountDialog } from "../src/components/add-account/AddAccountDialog";
import { ProvidersSection } from "../src/components/settings/ProvidersSection";
import { ProviderAddButton, ProviderAddTriggerProvider, useAccountCount } from "../src/components/settings/provider-add-trigger";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const view = params.get("view") ?? "chooser";
const plansMode = params.get("plans") ?? "found";
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const AVAILABLE = [
  {
    id: "player-one-provider",
    label: "Player One Provider",
    baseUrl: "https://providers.1p.dev",
    authKinds: ["api_key"],
    connectableByAgent: true,
    card: {
      auth: "api_key",
      description: "AI that comes with your Player One plan.",
      keyPlaceholder: "Player One Provider client key",
      keyHelp: {
        url: "https://providers.1p.dev/v0/resource/plugins/cpa-key-billing/ui#account",
        linkText: "Open your Player One Provider account",
        hint: "— paste your client key here.",
      },
    },
    connectCards: [
      {
        cardId: "player-one-provider",
        provider: "player-one-provider",
        title: "Player One Provider",
        subtitle: "AI that comes with your Player One plan.",
        auth: "api_key",
      },
    ],
    account: {
      billingNote: "Billed through Player One. Plans and usage windows apply per key.",
      accountPlan: true,
    },
    newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" } },
  },
  {
    id: "player-one-trial",
    label: "Player One AI",
    baseUrl: "https://providers.1p.dev",
    authKinds: [],
    connectableByAgent: false,
    connectCards: [
      {
        cardId: "player-one-trial",
        provider: "player-one-trial",
        title: "Player One AI",
        subtitle: "AI that comes with your Player One plan.",
        auth: "api_key",
        hiddenFromAdd: true,
      },
    ],
    uiMeta: {
      displayName: "Player One AI",
      logo: "player-one-provider",
      familyId: "Player One",
      headerChipMode: "usage",
    },
    newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" } },
  },
  {
    id: "openai",
    label: "OpenAI",
    newAccount: { key: { serves: ["chat", "image-generation"], phrase: "pay_per_use" } },
  },
  {
    id: "anthropic",
    label: "Anthropic",
    newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" }, signIn: { serves: ["chat"], phrase: "in_your_plan" } },
  },
];

const ACCOUNTS = [
  {
    id: "player-one-trial:plan-free-trial",
    provider: "player-one-trial",
    source: "profile",
    type: "api_key",
    preview: "Vault key",
    baseUrl: "https://providers.1p.dev",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "included",
    catalogueIncluded: true,
    accountPlan: false,
  },
  {
    id: "player-one-provider:default",
    provider: "player-one-provider",
    source: "profile",
    type: "api_key",
    preview: "Vault key",
    baseUrl: "https://providers.1p.dev",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "api",
    accountPlan: false,
    catalogueAccount: {
      billingNote: "Billed through Player One. Plans and usage windows apply per key.",
      accountPlan: true,
    },
  },
];

const PLANS_FOUND = {
  status: "ok",
  plans: [
    {
      id: "free-trial",
      name: "Free trial",
      displayName: "Player One AI",
      status: "active",
      profileId: "player-one-trial:plan-free-trial",
      account: "connected",
    },
    {
      id: "pro",
      name: "Pro",
      displayName: "Player One Provider",
      status: "active",
      profileId: "player-one-provider:plan-pro",
      account: "available",
    },
  ],
  added: [],
  removed: [],
  rotated: [],
};

function answer(method: string, request?: Record<string, unknown>): unknown | undefined {
  switch (method) {
    case "providers.available":
      return { providers: AVAILABLE };
    case "onboard.status":
      return { providers: ACCOUNTS, accountOrder: {} };
    case "config.get":
      return { hash: "h", config: {} };
    case "providers.plans.check":
      return plansMode === "no-source" ? { status: "no-source" } : PLANS_FOUND;
    case "providers.usedFor": {
      const profileId = String(request?.profileId ?? "");
      const isTrial = profileId.startsWith("player-one-trial:");
      return {
        ok: true,
        profileId,
        rows: [
          {
            kind: "chat",
            place: "routable",
            routable: true,
            phrase: isTrial ? "included" : "pay_per_use",
            canBill: !isTrial,
          },
        ],
      };
    }
    case "usage.status":
      return {
        updatedAt: Date.now(),
        providers: [
          {
            provider: "player-one-trial",
            displayName: "Player One AI",
            profileId: "player-one-trial:plan-free-trial",
            error: "OAuth token refresh failed: invalid_grant",
            windows: [],
          },
        ],
      };
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> => {
  const own = answer(method, request);
  return own === undefined ? shellRequest(method, request ?? {}) : ({ type: "res", id: method, ok: true, payload: own } as ResponseFrame);
}) as GatewayClient["request"];

function AccountsHeader() {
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
    const id = window.setTimeout(
      () => void document.fonts.ready.then(() => requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true"))),
      450,
    );
    return () => window.clearTimeout(id);
  }, []);

  if (view === "trial-reconnect") {
    return (
      <div className="min-h-screen bg-background text-foreground">
        <AddAccountDialog
          open
          opensOn={{
            step: "connect",
            providerId: "player-one-trial",
            profileId: "player-one-trial:plan-free-trial",
          }}
          onClose={() => {}}
        />
      </div>
    );
  }

  if (view === "provider-card") {
    return (
      <div className="min-h-screen bg-background text-foreground">
        <AddAccountDialog
          open
          opensOn={{ step: "connect", providerId: "player-one-provider" }}
          onClose={() => {}}
        />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <div data-gallery-page="accounts" style={{ maxWidth: 760, margin: "0 auto", padding: "24px 16px" }}>
        <ProviderAddTriggerProvider>
          <div style={{ marginBottom: 20 }}>
            <AccountsHeader />
          </div>
          <ProvidersSection />
        </ProviderAddTriggerProvider>
      </div>
    </div>
  );
}

const initialUrl =
  view === "trial-window"
    ? "/admin/accounts?account=player-one-trial:plan-free-trial"
    : view === "provider-window"
      ? "/admin/accounts?account=player-one-provider:default"
      : "/admin/accounts";

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <MemoryRouter initialEntries={[initialUrl]}>
        <ProjectProvider>
          <SiteAssistProvider>
            <TooltipProvider>
              <Page />
            </TooltipProvider>
          </SiteAssistProvider>
        </ProjectProvider>
      </MemoryRouter>
    </GatewayContext.Provider>
  </StrictMode>,
);
