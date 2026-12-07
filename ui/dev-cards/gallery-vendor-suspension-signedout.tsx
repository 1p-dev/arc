/**
 * The real Accounts page (`ProvidersSection`) over a fake gateway where a Google Antigravity account
 * is BOTH suspended (`suspendedByProvider`) AND flagged signed out (`providers.health` `auth_permanent`)
 * AND cooling (`cooldowns.list` `suspended`). Verifies the account window shows the suspension notice
 * and appeal link, and NEVER offers "Sign in again" or "Clear cooldown".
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
const SUSPENDED = "google-antigravity:via:cliproxy:a8";
const APPEAL = "https://antigravity.google.com/appeal";

const PROVIDERS: Array<{ id: string } & Record<string, unknown>> = [
  {
    id: SUSPENDED,
    provider: "google-antigravity",
    source: "profile",
    type: "api_key",
    customName: "D2",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a8", ref: "a1b2c3d4e5f60718", label: "CLIProxyAPI" },
    disabledInRouter: true,
    suspendedByProvider: { appealUrl: APPEAL },
    account: { provider: "google-antigravity", profileSource: "oauth", email: "d2@example.com", fetchedAt: NOW - 5 * 60_000 },
  },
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
    account: { provider: "anthropic", profileSource: "oauth", email: "alex@example.com", planLabel: "Claude Max", fetchedAt: NOW - 6 * 60_000 },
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
        rows: [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false, decidedBy: "nothing" }],
      };
    case "cooldowns.list":
      return {
        cooldowns: [
          { profileId: SUSPENDED, provider: "google-antigravity", label: "D2", until: NOW + 5 * HOUR, reason: "suspended", scope: "account" },
        ],
      };
    case "providers.health":
      return {
        updatedAt: NOW,
        issues: [
          {
            profileId: SUSPENDED,
            provider: "google-antigravity",
            label: "D2",
            reason: "auth_permanent",
            severity: "error",
            title: "Signed out",
            message: "This account's sign-in expired.",
            action: "reconnect",
            actionLabel: "Sign in again",
            attention: true,
            credentialType: "oauth",
            source: "oauth_refresh",
          },
        ],
      };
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
