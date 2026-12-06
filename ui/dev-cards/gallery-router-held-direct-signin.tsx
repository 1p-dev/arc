/**
 * The real Accounts page (`ProvidersSection`) over a fake gateway showing a connected CLIProxyAPI
 * router whose Routers card surfaces a router account held by a direct sign-in (`heldByDirectSignIn: true`),
 * alongside the direct account and synced router accounts in the list below.
 *
 * Nothing here ships; vite serves it from `ui/` at `/dev-cards/gallery-router-held-direct-signin.html`.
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

const PROVIDERS: Array<{ id: string } & Record<string, unknown>> = [
  {
    id: "cliproxy:default",
    provider: "cliproxy",
    source: "profile",
    type: "api_key",
    customName: "CLIProxyAPI",
    routerType: "cliproxy",
    baseUrl: "http://127.0.0.1:8317/v1",
    routerKeyLinked: true,
    providerSwitchedOff: false,
    routable: false,
    accountKind: "api",
  },
  {
    id: "anthropic:via:cliproxy:a5",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    customName: "Dev Claude",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    account: { provider: "anthropic", profileSource: "oauth", email: "dev@example.com", planLabel: "Claude Max", fetchedAt: NOW - 4 * 60_000 },
  },
  {
    id: "anthropic:via:cliproxy:a1",
    provider: "anthropic",
    source: "profile",
    type: "api_key",
    customName: "Team Claude",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref: "ref-claude-a1", label: "CLIProxyAPI" },
    account: { provider: "anthropic", profileSource: "oauth", email: "team@example.com", planLabel: "Claude Max", fetchedAt: NOW - 5 * 60_000 },
  },
  {
    id: "openai-codex:via:cliproxy:a2",
    provider: "openai-codex",
    source: "profile",
    type: "api_key",
    customName: "Team Codex",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a2", ref: "ref-codex-a2", label: "CLIProxyAPI" },
    account: { provider: "openai-codex", profileSource: "oauth", email: "team@example.com", planLabel: "Plus", fetchedAt: NOW - 5 * 60_000 },
  },
];

function answer(method: string, request: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return { providers: PROVIDERS, accountOrder: {} };
    case "providers.usedFor":
      return {
        profileId: request.profileId,
        stepOpen: false,
        rows: [
          {
            kind: "chat",
            place: request.profileId === "cliproxy:default" ? "not_routable" : "routable",
            routable: request.profileId !== "cliproxy:default",
            phrase: "in_your_plan",
            canBill: false,
            decidedBy: "nothing",
          },
        ],
      };
    case "routers.panel.status":
      return {
        instanceId: "cliproxy",
        supported: true,
        enabled: true,
        hasBaseUrl: true,
        routerOriginConfigured: false,
        managementKeyLinked: true,
        managementKeyItem: { id: "vault-mgmt-1", name: "cliproxy-mgmt", title: "CLIProxyAPI management key" },
        defaultPinnedSha256: [],
        ready: false,
        accounts: {
          usageDays: 30,
          upstreams: [
            {
              id: "anthropic",
              company: "anthropic",
              kind: "subscription",
              label: "anthropic",
              modelCount: 4,
              accounts: [
                { ref: "ref-claude-a1", label: "team@example.com", status: "active", profileId: "anthropic:via:cliproxy:a1" },
                { ref: "ref-claude-a5", label: "dev@example.com", status: "active", heldByDirectSignIn: true },
              ],
            },
            {
              id: "openai-codex",
              company: "openai-codex",
              kind: "subscription",
              label: "openai-codex",
              modelCount: 3,
              accounts: [
                { ref: "ref-codex-a2", label: "team@example.com", status: "active", profileId: "openai-codex:via:cliproxy:a2" },
              ],
            },
          ],
        },
      };
    case "cooldowns.list":
      return { cooldowns: [] };
    case "config.get":
      return { config: {} };
    case "models.purposes":
      return { revision: 1, purposes: {} };
    case "usage.status":
      return { updatedAt: NOW, providers: [] };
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
      <div data-gallery-page="providers" style={{ maxWidth: 820, margin: "0 auto", padding: "24px 16px" }}>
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
