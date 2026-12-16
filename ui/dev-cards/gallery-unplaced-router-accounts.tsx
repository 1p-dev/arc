/**
 * Real-component visual gallery for T-1215 unplaced router accounts on Admin > Accounts & Pools
 * and Pool Settings. Uses neutral example data only (no private hostnames, emails, or real
 * customer/project names). Served by Vite from `ui/` at `/dev-cards/gallery-unplaced-router-accounts.html`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import "../src/index.css";
import AdminSidebar from "../src/components/sidebar/AdminSidebar";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import {
  ADMIN_SIDEBAR_COLLAPSED_KEY,
  ADMIN_SIDEBAR_RAIL_WIDTH,
  AdminSidebarProvider,
  useAdminSidebar,
} from "../src/contexts/AdminSidebarContext";
import { DevModeProvider } from "../src/contexts/DevModeContext";
import { DevelopmentModeProvider } from "../src/contexts/DevelopmentModeContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import AdminAccounts from "../src/pages/admin/AdminAccounts";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const rawMode = params.get("mode");
const mode = rawMode === "before" ? "before" : rawMode === "single" ? "single" : "after";
const layout = params.get("layout") === "phone" ? "phone" : "desktop";

document.documentElement.classList.toggle("dark", theme === "dark");
try {
  localStorage.setItem("aa-theme", theme);
  localStorage.setItem(ADMIN_SIDEBAR_COLLAPSED_KEY, "0");
  localStorage.setItem("aa:openMenu:admin", JSON.stringify(["providers"]));
} catch {
  /* ignore */
}

const NOW = Date.now();
const HOUR = 3_600_000;

const ROUTER_ID = "cliproxy:default";
const CLAUDE_STUDIO = "anthropic:via:cliproxy:a1";
const CLAUDE_WORK = "anthropic:via:cliproxy:a2";
const CODEX_TEAM = "openai-codex:via:cliproxy:a3";
const CODEX_SHARED = "openai-codex:via:cliproxy:a4";
const GEMINI_PRO = "google:via:cliproxy:a5";
const CLAUDE_API = "anthropic:direct-api";
const OPENAI_API = "openai:direct-api";

const G1_CLAUDE_MAIN = "anthropic:via:cliproxy:a6";
const G1_CODEX_MAIN = "openai-codex:via:cliproxy:a7";

const UNPLACED_1 = "anthropic:via:cliproxy:a8";
const UNPLACED_2 = "anthropic:via:cliproxy:a9";

const PROVIDERS: Array<{ id: string } & Record<string, unknown>> = [
  {
    id: ROUTER_ID,
    provider: "cliproxy",
    source: "profile",
    type: "api_key",
    customName: "CLIProxyAPI",
    baseUrl: "http://127.0.0.1:8317",
    routerType: "cliproxy",
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "cliproxy", profileSource: "api_key" },
  },
  {
    id: CLAUDE_STUDIO,
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    customName: "Studio Claude",
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a1", ref: "claude-a1", label: "CLIProxyAPI" },
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "anthropic", profileSource: "oauth", email: "studio@example.com", planLabel: "Claude Max", fetchedAt: NOW - 5 * 60_000 },
  },
  {
    id: CLAUDE_WORK,
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    customName: "Work Claude",
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a2", ref: "claude-a2", label: "CLIProxyAPI" },
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "anthropic", profileSource: "oauth", email: "work@example.com", planLabel: "Claude Max", fetchedAt: NOW - 6 * 60_000 },
  },
  {
    id: CODEX_TEAM,
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    customName: "Team Codex",
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a3", ref: "codex-a3", label: "CLIProxyAPI" },
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "openai-codex", profileSource: "oauth", email: "team@example.com", planLabel: "ChatGPT Pro", fetchedAt: NOW - 8 * 60_000 },
  },
  {
    id: CODEX_SHARED,
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    customName: "Shared Codex",
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a4", ref: "codex-a4", label: "CLIProxyAPI" },
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "openai-codex", profileSource: "oauth", email: "shared@example.com", planLabel: "ChatGPT Plus", fetchedAt: NOW - 9 * 60_000 },
  },
  {
    id: GEMINI_PRO,
    provider: "google",
    source: "profile",
    type: "oauth",
    customName: "Gemini Pro",
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a5", ref: "gemini-a5", label: "CLIProxyAPI" },
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "google", profileSource: "oauth", email: "gemini@example.com", fetchedAt: NOW - 11 * 60_000 },
  },
  {
    id: CLAUDE_API,
    provider: "anthropic",
    source: "profile",
    type: "api_key",
    customName: "Anthropic API",
    routable: false,
    accountKind: "api",
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "anthropic", profileSource: "api_key", fetchedAt: NOW - 12 * 60_000 },
  },
  {
    id: OPENAI_API,
    provider: "openai",
    source: "profile",
    type: "api_key",
    customName: "OpenAI API",
    routable: false,
    accountKind: "api",
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "openai", profileSource: "api_key", fetchedAt: NOW - 14 * 60_000 },
  },
  {
    id: G1_CLAUDE_MAIN,
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a6", ref: "claude-a6", label: "CLIProxyAPI" },
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "anthropic", profileSource: "oauth", email: "g1-main@example.com", planLabel: "Claude Max", fetchedAt: NOW - 7 * 60_000 },
  },
  {
    id: G1_CODEX_MAIN,
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a7", ref: "codex-a7", label: "CLIProxyAPI" },
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "openai-codex", profileSource: "oauth", email: "g1-codex@example.com", planLabel: "ChatGPT Pro", fetchedAt: NOW - 7 * 60_000 },
  },
  {
    id: UNPLACED_1,
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a8", ref: "claude-a8", label: "CLIProxyAPI" },
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "anthropic", profileSource: "oauth", email: "alex@g1.example.com", planLabel: "Claude Max", fetchedAt: NOW - 2 * 60_000 },
  },
  {
    id: UNPLACED_2,
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a9", ref: "claude-a9", label: "CLIProxyAPI" },
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "anthropic", profileSource: "oauth", email: "maya@g1.example.com", planLabel: "Claude Max", fetchedAt: NOW - 60_000 },
  },
];

type MutablePool = {
  id: string;
  name: string;
  isDefault: boolean;
  accountOrder: string[];
  disabledKinds: Record<string, true>;
  strategy: { kind: "inherit" };
  readyCount: number;
  accountCount: number;
};

const poolsState: MutablePool[] =
  mode === "single"
    ? [
        {
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: [CLAUDE_STUDIO, CLAUDE_WORK, CODEX_TEAM, CODEX_SHARED, GEMINI_PRO, CLAUDE_API, OPENAI_API],
          disabledKinds: {},
          strategy: { kind: "inherit" },
          readyCount: 7,
          accountCount: 7,
        },
      ]
    : [
        {
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: [CLAUDE_STUDIO, CLAUDE_WORK, CODEX_TEAM, CODEX_SHARED, GEMINI_PRO, CLAUDE_API, OPENAI_API],
          disabledKinds: {},
          strategy: { kind: "inherit" },
          readyCount: 7,
          accountCount: 7,
        },
        {
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: [G1_CLAUDE_MAIN, G1_CODEX_MAIN],
          disabledKinds: {},
          strategy: { kind: "inherit" },
          readyCount: 2,
          accountCount: 2,
        },
      ];

let unpooledState: string[] = mode === "before" ? [] : [UNPLACED_1, UNPLACED_2];

function answer(method: string, request: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return { providers: PROVIDERS, accountOrder: {} };
    case "providers.usedFor": {
      const pid = String(request.profileId ?? "");
      if (pid === CLAUDE_API || pid === OPENAI_API) {
        return {
          profileId: pid,
          stepOpen: false,
          rows: [
            { kind: "chat", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, why: "plan_covers" },
          ],
        };
      }
      return {
        profileId: pid,
        stepOpen: false,
        rows: [
          { kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false, position: 1 },
        ],
      };
    }
    case "cooldowns.list":
      return { cooldowns: [] };
    case "routers.panel.status":
      return {
        instanceId: "cliproxy",
        supported: true,
        ready: true,
        managementKeyLinked: true,
        links: { management: "http://127.0.0.1:8317/management.html" },
      };
    case "pools.list":
      return {
        defaultPoolId: "default",
        agentPools: {},
        unpooledProfileIds: [...unpooledState],
        pools: poolsState.map((pool) => ({
          ...pool,
          accountOrder: [...pool.accountOrder],
          accountCount: pool.accountOrder.length,
          readyCount: pool.accountOrder.length,
        })),
      };
    case "pools.update": {
      const id = String(request.id ?? "");
      const target = poolsState.find((pool) => pool.id === id);
      if (!target) return { pool: null };
      if (Array.isArray(request.accountOrder)) {
        target.accountOrder = request.accountOrder.filter((entry): entry is string => typeof entry === "string");
        target.accountCount = target.accountOrder.length;
        target.readyCount = target.accountOrder.length;
        const placed = new Set(poolsState.flatMap((pool) => pool.accountOrder));
        unpooledState = unpooledState.filter((profileId) => !placed.has(profileId));
      }
      if (typeof request.name === "string" && request.name.trim()) {
        target.name = request.name.trim();
      }
      return {
        pool: {
          ...target,
          accountOrder: [...target.accountOrder],
        },
      };
    }
    case "routing.profiles.list":
      return { profiles: [] };
    case "routing.get":
      return { providerOrder: [], rules: [] };
    case "providers.available":
      return { providers: [] };
    case "config.get":
      return { config: {} };
    case "models.purposes":
      return { revision: 1, purposes: {} };
    case "usage.status":
      return {
        updatedAt: NOW,
        providers: [
          {
            provider: "anthropic",
            profileId: CLAUDE_STUDIO,
            displayName: "Studio Claude",
            plan: "Claude Max",
            viaRef: "claude-a1",
            windows: [{ label: "Weekly", usedPercent: 42, resetAt: NOW + 48 * HOUR }],
          },
          {
            provider: "anthropic",
            profileId: CLAUDE_WORK,
            displayName: "Work Claude",
            plan: "Claude Max",
            viaRef: "claude-a2",
            windows: [{ label: "Weekly", usedPercent: 28, resetAt: NOW + 48 * HOUR }],
          },
          {
            provider: "openai-codex",
            profileId: CODEX_TEAM,
            displayName: "Team Codex",
            plan: "ChatGPT Pro",
            viaRef: "codex-a3",
            windows: [{ label: "Weekly", usedPercent: 64, resetAt: NOW + 48 * HOUR }],
          },
          {
            provider: "openai-codex",
            profileId: CODEX_SHARED,
            displayName: "Shared Codex",
            plan: "ChatGPT Plus",
            viaRef: "codex-a4",
            windows: [{ label: "Weekly", usedPercent: 19, resetAt: NOW + 48 * HOUR }],
          },
          {
            provider: "google",
            profileId: GEMINI_PRO,
            displayName: "Gemini Pro",
            viaRef: "gemini-a5",
            windows: [{ label: "Weekly", usedPercent: 12, resetAt: NOW + 48 * HOUR }],
          },
          {
            provider: "anthropic",
            profileId: G1_CLAUDE_MAIN,
            displayName: "g1-main@example.com",
            plan: "Claude Max",
            viaRef: "claude-a6",
            windows: [{ label: "Weekly", usedPercent: 51, resetAt: NOW + 48 * HOUR }],
          },
          {
            provider: "openai-codex",
            profileId: G1_CODEX_MAIN,
            displayName: "g1-codex@example.com",
            plan: "ChatGPT Pro",
            viaRef: "codex-a7",
            windows: [{ label: "Weekly", usedPercent: 24, resetAt: NOW + 48 * HOUR }],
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
  const own = answer(method, request ?? {});
  return own === undefined
    ? shellRequest(method, request ?? {})
    : ({ type: "res", id: method, ok: true, payload: own } as ResponseFrame);
}) as GatewayClient["request"];

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function DesktopFrame() {
  const { width, collapsed } = useAdminSidebar();
  return (
    <div className="min-h-[100dvh] bg-background text-foreground">
      <AdminSidebar />
      <div style={{ paddingLeft: collapsed ? ADMIN_SIDEBAR_RAIL_WIDTH : width }} className="h-[100dvh]">
        <AdminAccounts />
      </div>
    </div>
  );
}

function Page() {
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void document.fonts.ready.then(() => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            document.body.setAttribute("data-gallery-ready", "true");
          });
        });
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <ThemeProvider attribute="class" defaultTheme={theme} storageKey="aa-theme">
      <GatewayContext.Provider value={gateway}>
        <QueryClientProvider client={queryClient}>
          <DevModeProvider>
            <DevelopmentModeProvider>
              <SiteAssistProvider>
                <TooltipProvider>
                  <HeaderSearchProvider>
                    <MemoryRouter initialEntries={["/admin/accounts"]}>
                      <SiteSettingsProvider>
                        <ProjectProvider>
                          <AdminSidebarProvider>
                            {layout === "phone" ? (
                              <div className="min-h-[100dvh] bg-background text-foreground">
                                <AdminAccounts />
                              </div>
                            ) : (
                              <DesktopFrame />
                            )}
                            <Toaster />
                          </AdminSidebarProvider>
                        </ProjectProvider>
                      </SiteSettingsProvider>
                    </MemoryRouter>
                  </HeaderSearchProvider>
                </TooltipProvider>
              </SiteAssistProvider>
            </DevelopmentModeProvider>
          </DevModeProvider>
        </QueryClientProvider>
      </GatewayContext.Provider>
    </ThemeProvider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
