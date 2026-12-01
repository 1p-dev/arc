/**
 * A CLIProxyAPI router on the Accounts page (router plan B4, F4). `?state=missing` is a router saved without its
 * address: its row reads "Needs address" with "Set address" under it. `?state=set` is the same router with its
 * address: its window lists the Address with Change, which opens the router's card on the same account. A Claude
 * sign-in sits beside it for comparison. `?state=shared` adds a second account on the router and a linked management key,
 * which the card names before it saves a new address. Nothing here ships; it sits outside the app's entry graph and is served by
 * `vite` from `ui/` at `/dev-cards/gallery-router-address.html`. `gallery-router-address.shoot.mjs` shoots it.
 * `theme=dark` applies the app's theme class.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { ProvidersSection } from "../src/components/settings/ProvidersSection";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { ProviderAddTriggerProvider } from "../src/components/settings/provider-add-trigger";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const NOW = Date.now();
const missing = params.get("state") === "missing";
// A router with a second account and its management key linked: Change names both before it saves.
const shared = params.get("state") === "shared";

const ROUTER = {
  id: "cliproxy:providers-1p-dev",
  provider: "cliproxy",
  source: "profile",
  type: "api_key",
  preview: "Vault key",
  customName: "providers.1p.dev",
  providerSwitchedOff: false,
  routable: true,
  accountKind: "api",
  ...(missing ? { needsAddress: true } : { baseUrl: "https://providers.1p.dev/v1" }),
  ...(shared ? { routerKeyLinked: true } : {}),
};

const PROVIDERS: Array<{ id: string } & Record<string, unknown>> = [
  {
    id: "anthropic:d1",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    customName: "D1",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    account: { provider: "anthropic", profileSource: "oauth", email: "d1@example.com", planLabel: "Claude Max", fetchedAt: NOW },
    catalogueAccount: { plan: "oauth" },
  },
  ROUTER,
  ...(shared ? [{ ...ROUTER, id: "cliproxy:work", customName: "Work router" }] : []),
];

const CONNECTABLE = [
  {
    id: "cliproxy",
    label: "CLIProxyAPI",
    authKinds: ["api_key"],
    connectableByAgent: true,
    card: {
      auth: "api_key",
      description: "Connect your own CLIProxyAPI router with its address and client key",
      keyPlaceholder: "CLIProxyAPI client key",
      logo: "cliproxy.png",
      baseUrlField: {
        label: "Router address",
        placeholder: "https://router.example.com",
        hint: "Your CLIProxyAPI router URL (with or without /v1).",
      },
      hiddenFromAdd: true,
    },
    newAccount: { key: { serves: ["chat", "image-generation"], phrase: "pay_per_use" } },
  },
];

function usedFor(profileId: string) {
  const rows =
    profileId === ROUTER.id
      ? [
          { kind: "chat", place: "routable", routable: true, phrase: "pay_per_use", canBill: true, decidedBy: "nothing" },
          { kind: "image-generation", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, decidedBy: "nothing" },
        ]
      : [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false, decidedBy: "nothing" }];
  return { profileId, stepOpen: false, rows };
}

function answer(method: string, request: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return { providers: PROVIDERS, accountOrder: {} };
    case "routing.get":
      return { table: { providerOrder: ["anthropic", "cliproxy"], rules: [], lists: [] } };
    case "providers.usedFor":
      return usedFor(typeof request.profileId === "string" ? request.profileId : "");
    case "providers.available":
      return { providers: CONNECTABLE };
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

function Page() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);
  return (
    <div className="min-h-screen bg-background text-foreground">
      <div data-gallery-page="router-address" style={{ maxWidth: 760, margin: "0 auto", padding: "24px 16px" }}>
        <ProviderAddTriggerProvider>
          <ProvidersSection />
        </ProviderAddTriggerProvider>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <MemoryRouter initialEntries={["/admin/accounts"]}>
        {/* The connect step's key goes to a project's Vault, so the card needs a project scope to draw its fields. */}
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
