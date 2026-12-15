/**
 * Gallery page for verifying the real Accounts & Pools page (`ProvidersSection`)
 * drops computers' own sign-ins (`type: "machine"`) from the list, title count,
 * pool counts, and Pool Settings modal, and renders the quiet link to
 * Admin > Harnesses > Machines. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components -- gallery entry */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import AdminSidebar from "../src/components/sidebar/AdminSidebar";
import { ProviderStatusBar } from "../src/components/settings/ProviderStatusBar";
import { ProvidersHeaderActions, ProvidersSection } from "../src/components/settings/ProvidersSection";
import {
  ProviderAddButton,
  ProviderAddTriggerProvider,
  useAccountCount,
} from "../src/components/settings/provider-add-trigger";
import { TooltipProvider } from "../src/components/ui/tooltip";
import {
  ADMIN_SIDEBAR_COLLAPSED_KEY,
  AdminSidebarProvider,
  useAdminSidebar,
} from "../src/contexts/AdminSidebarContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import SettingsSurface from "../src/pages/Settings";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");
window.localStorage.setItem(ADMIN_SIDEBAR_COLLAPSED_KEY, "0");

const NOW = Date.now();
const MACHINE_ID = "google-antigravity:node-workstation-wsl";

const ROUTER_ROW = {
  id: "cliproxy:default",
  provider: "cliproxy",
  canonicalProvider: "cliproxy",
  source: "profile",
  type: "api_key",
  routerType: "cliproxy",
  customName: "CLIProxyAPI",
  baseUrl: "http://127.0.0.1:8317",
  providerSwitchedOff: false,
  routable: true,
};

const POOL_ACCOUNTS: Array<{ id: string } & Record<string, unknown>> = [
  {
    id: "anthropic:work",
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
      email: "alex@example.com",
      planLabel: "Claude Max",
      fetchedAt: NOW - 15 * 60_000,
    },
  },
  {
    id: "openai-codex:personal",
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    customName: "Personal",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    account: {
      provider: "openai-codex",
      profileSource: "oauth",
      email: "alex@example.com",
      planLabel: "ChatGPT Plus",
      fetchedAt: NOW - 20 * 60_000,
    },
  },
  {
    id: "anthropic:via:cliproxy:t1",
    provider: "anthropic",
    source: "profile",
    type: "api_key",
    customName: "Team",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "t1",
      ref: "acct-team-1",
      label: "CLIProxyAPI",
    },
    account: {
      provider: "anthropic",
      profileSource: "api_key",
      email: "sam@example.com",
      planLabel: "Claude Pro",
      fetchedAt: NOW - 12 * 60_000,
    },
  },
];

const MACHINE_ROW = {
  id: MACHINE_ID,
  provider: "google-antigravity",
  source: "profile",
  type: "machine",
  providerSwitchedOff: false,
  routable: false,
  accountKind: "subscription",
  accountPlan: true,
  machineSignIn: {
    nodeId: "node-workstation-wsl",
    computerName: "workstation-wsl",
    email: "alex@example.com",
    status: "signed-in",
    statusAt: NOW - 10 * 60_000,
    plan: "Ultra",
    onlyHarness: "antigravity",
  },
};

// Feed the machine sign-in row in onboard.status and in Default Pool so the
// real ProvidersSection proves it filters both the rows and pool counts.
const PROVIDERS = [ROUTER_ROW, ...POOL_ACCOUNTS, MACHINE_ROW];
const POOLS = [
  {
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:work", "openai-codex:personal", "anthropic:via:cliproxy:t1", MACHINE_ID],
    strategy: { kind: "inherit" },
    accountCount: 4,
    readyCount: 3,
  },
  {
    id: "pool-client",
    name: "Client Work",
    isDefault: false,
    accountOrder: ["anthropic:via:cliproxy:t1", "openai-codex:personal"],
    strategy: { kind: "inherit" },
    accountCount: 2,
    readyCount: 2,
  },
];

function answer(method: string, request: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return { providers: PROVIDERS, accountOrder: {} };
    case "pools.list":
      return { pools: POOLS, defaultPoolId: "default", agentPools: {} };
    case "routing.profiles.list":
      return { profiles: [] };
    case "providers.usedFor": {
      const profileId = String(request.profileId ?? "");
      return {
        profileId,
        stepOpen: false,
        rows: [
          {
            kind: "chat",
            place: "routable",
            routable: true,
            phrase: "in_your_plan",
            canBill: false,
            decidedBy: "nothing",
          },
        ],
      };
    }
    case "cooldowns.list":
      return { cooldowns: [] };
    case "providers.health":
      return { updatedAt: NOW, issues: [] };
    case "usage.status":
      return { updatedAt: NOW, providers: [] };
    case "models.purposes":
      return { revision: 1, purposes: {} };
    case "config.get":
      return { config: {} };
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> => {
  const own = answer(method, request ?? {});
  return own === undefined
    ? shellRequest(method, request ?? {})
    : ({ type: "res", id: method, ok: true, payload: own } as ResponseFrame);
}) as GatewayClient["request"];

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function AccountsTitle() {
  const accountCount = useAccountCount();
  return <>{accountCount !== null ? `Accounts (${accountCount})` : "Accounts"}</>;
}

function AccountsFrame() {
  const { width, collapsed } = useAdminSidebar();
  const offsetPx = collapsed ? 56 : width;

  useEffect(() => {
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
      <AdminSidebar />
      <div
        data-shell-page-column
        className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
        style={{ paddingLeft: offsetPx }}
      >
        <ProviderAddTriggerProvider>
          <SettingsSurface
            tab="Providers"
            title={<AccountsTitle />}
            underDescription={<ProvidersHeaderActions />}
            actions={<ProviderAddButton />}
          >
            <div className="space-y-6">
              <ProviderStatusBar />
              <ProvidersSection />
            </div>
          </SettingsSurface>
        </ProviderAddTriggerProvider>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/admin/accounts"]}>
              <ProjectProvider>
                <HeaderSearchProvider>
                  <AdminSidebarProvider>
                    <AccountsFrame />
                  </AdminSidebarProvider>
                </HeaderSearchProvider>
              </ProjectProvider>
            </MemoryRouter>
          </TooltipProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);
