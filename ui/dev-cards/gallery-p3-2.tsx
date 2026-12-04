/**
 * Visual verification gallery for P3-2:
 * - Admin > Accounts & Pools (single Default Pool vs multi-pool + Pool Settings modal + filter bar + Routers block)
 * - Admin > Harnesses (Mode 1 Endpoint-routed Pool + Profile + Ready accounts preview,
 *   Mode 2 Machine-signed-in Antigravity paired machines + active/stale sessions,
 *   Tab 2 LLM Endpoints)
 *
 * Served by `vite` from `ui/` at `/dev-cards/gallery-p3-2.html`.
 * Query params:
 *   ?screen=accounts|harnesses|antigravity|endpoints
 *   ?pools=single|multi
 *   ?theme=light|dark
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { Toaster } from "../src/components/ui/sonner";
import { GatewayContext } from "../src/gateway/store";
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import AdminAccounts from "../src/pages/admin/AdminAccounts";
import AdminHarnesses from "../src/pages/admin/AdminHarnesses";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const screenMode = params.get("screen") ?? "accounts";
const poolsMode = params.get("pools") ?? "single";
document.documentElement.classList.toggle("dark", theme === "dark");

const FIXED_NOW = Date.parse("2026-12-04T02:00:00Z");

const ACCOUNTS_FIXTURE = [
  {
    id: "anthropic:work",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    customName: "Claude Work",
    account: { provider: "anthropic", profileSource: "oauth", email: "team@example.com", planLabel: "Claude Max", fetchedAt: FIXED_NOW },
  },
  {
    id: "via:cliproxy:a1",
    provider: "anthropic",
    source: "profile",
    type: "api_key",
    accountKind: "subscription",
    customName: "Claude Shared",
    account: { provider: "anthropic", profileSource: "oauth", planLabel: "Claude Max 20x", fetchedAt: FIXED_NOW },
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a1", ref: "r-a1", label: "CLIProxyAPI" },
  },
  {
    id: "openai-codex:main",
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    customName: "ChatGPT Main",
    account: { provider: "openai-codex", profileSource: "oauth", email: "dev@example.com", planLabel: "ChatGPT Pro", fetchedAt: FIXED_NOW },
  },
  {
    id: "via:cliproxy:a2",
    provider: "google-antigravity",
    source: "profile",
    type: "api_key",
    accountKind: "subscription",
    customName: "Antigravity Pool",
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a2", ref: "r-a2", label: "CLIProxyAPI" },
  },
  {
    id: "openai:billing",
    provider: "openai",
    source: "profile",
    type: "api_key",
    accountKind: "api",
    customName: "OpenAI API",
  },
  {
    id: "xai:key",
    provider: "xai",
    source: "profile",
    type: "api_key",
    accountKind: "api",
    customName: "xAI Grok Key",
  },
  {
    id: "cliproxy:default",
    provider: "cliproxy",
    source: "profile",
    type: "api_key",
    routerType: "cliproxy",
    customName: "CLIProxyAPI",
    baseUrl: "http://127.0.0.1:8317/v1",
    preview: "Vault key",
  },
];

const USED_FOR: Record<string, Array<Record<string, unknown>>> = {
  "anthropic:work": [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false }],
  "via:cliproxy:a1": [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false }],
  "openai-codex:main": [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false }],
  "via:cliproxy:a2": [{ kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false }],
  "openai:billing": [{ kind: "chat", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true }],
  "xai:key": [{ kind: "chat", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true }],
  "cliproxy:default": [{ kind: "chat", place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false }],
};

const POOLS_SINGLE = [
  {
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: [
      "anthropic:work",
      "via:cliproxy:a1",
      "openai-codex:main",
      "via:cliproxy:a2",
      "openai:billing",
      "xai:key",
    ],
    strategy: { kind: "inherit" as const },
    accountCount: 6,
    readyCount: 5,
  },
];

const POOLS_MULTI = [
  ...POOLS_SINGLE,
  {
    id: "studio",
    name: "Studio",
    isDefault: false,
    accountOrder: ["anthropic:work", "via:cliproxy:a1", "openai-codex:main"],
    disabledKinds: { "image-generation": true as const },
    strategy: { kind: "auto" as const },
    accountCount: 3,
    readyCount: 2,
  },
  {
    id: "pool-3",
    name: "Client X",
    isDefault: false,
    accountOrder: ["openai:billing", "xai:key"],
    strategy: { kind: "profile" as const, profileId: "fast-code" },
    accountCount: 2,
    readyCount: 2,
  },
];

const PROFILES = [
  {
    id: "claude-code",
    label: "Claude Code",
    harness: "claude",
    models: ["anthropic/claude-opus-5-5[high]", "anthropic/claude-sonnet-5"],
    onLimit: "fallover",
    followsCatalogue: false,
    usedBy: { harnessAgents: ["claude"], agents: [], rules: [], default: false },
  },
  {
    id: "fast-code",
    label: "Fast Coding",
    models: ["anthropic/claude-sonnet-5", "openai-codex/gpt-6.2-sol"],
    onLimit: "fallover",
    usedBy: { harnessAgents: [], agents: ["builder"], rules: [], default: false },
  },
];

function createP32Gateway(): GatewayClient {
  const base = createShellGateway();
  let pools = poolsMode === "multi" ? [...POOLS_MULTI] : [...POOLS_SINGLE];
  const origRequest = base.request.bind(base);

  const patchedRequest = async (method: string, reqParams: Record<string, unknown> = {}): Promise<ResponseFrame> => {
    const ok = (payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });

    if (method === "onboard.status") {
      return ok({ providers: ACCOUNTS_FIXTURE });
    }
    if (method === "config.get") {
      return ok({ config: {} });
    }
    if (method === "pools.list") {
      return ok({ defaultPoolId: "default", pools });
    }
    if (method === "pools.create") {
      const next = {
        id: `pool-${pools.length + 1}`,
        name: String(reqParams.name ?? `Pool #${pools.length + 1}`),
        isDefault: false,
        accountOrder: Array.isArray(reqParams.accountOrder) ? (reqParams.accountOrder as string[]) : [],
        disabledKinds: reqParams.disabledKinds as Record<string, true> | undefined,
        strategy: (reqParams.strategy as { kind: "inherit" }) ?? { kind: "inherit" },
        accountCount: Array.isArray(reqParams.accountOrder) ? reqParams.accountOrder.length : 0,
      };
      pools = [...pools, next];
      return ok({ pool: next });
    }
    if (method === "pools.update") {
      pools = pools.map((p) => (p.id === reqParams.id ? { ...p, ...reqParams } : p));
      return ok({ pool: pools.find((p) => p.id === reqParams.id) });
    }
    if (method === "pools.delete") {
      pools = pools.filter((p) => p.id !== reqParams.id);
      return ok({ ok: true });
    }
    if (method === "providers.usedFor") {
      const id = String(reqParams.profileId ?? "");
      return ok({ ok: true, profileId: id, stepOpen: false, rows: USED_FOR[id] ?? [] });
    }
    if (method === "cooldowns.list") {
      return ok({
        cooldowns: [
          { profileId: "via:cliproxy:a1", reason: "rate_limit", until: FIXED_NOW + 42 * 60_000 },
        ],
      });
    }
    if (method === "providers.usage") {
      return ok({
        updatedAt: FIXED_NOW,
        providers: [
          { profileId: "anthropic:work", provider: "anthropic", windows: [{ label: "7-day", usedPercent: 34 }] },
          { profileId: "via:cliproxy:a1", provider: "anthropic", plan: "Claude Max 20x", windows: [{ label: "7-day", usedPercent: 88 }] },
          { profileId: "openai-codex:main", provider: "openai-codex", windows: [{ label: "7-day", usedPercent: 21 }] },
        ],
      });
    }
    if (method === "routers.panel.status") {
      return ok({
        instanceId: "cliproxy",
        supported: true,
        enabled: true,
        hasBaseUrl: true,
        routerOriginConfigured: true,
        managementKeyLinked: true,
        defaultPinnedSha256: [],
        ready: true,
      });
    }
    if (method === "routing.profiles.list") {
      return ok({ profiles: PROFILES });
    }
    if (method === "routing.table.get") {
      return ok({ providerOrder: [], rules: [], lists: [] });
    }
    if (method === "harnesses.pool.get") {
      const harness = String(reqParams.harness ?? "claude");
      if (harness === "antigravity") {
        return ok({
          harness: "antigravity",
          scope: "harness:antigravity",
          transportMode: "machine-signed-in",
          defaultMachineId: "node-pc-1",
          machines: [
            {
              nodeId: "node-pc-1",
              displayName: "host.example.com-wsl",
              online: true,
              signedIn: true,
              quotaState: "healthy",
              activeSessions: 2,
              staleSessions: 1,
            },
            {
              nodeId: "node-studio-mac",
              displayName: "studio-macbook",
              online: false,
              signedIn: true,
              quotaState: "exhausted",
              activeSessions: 0,
              staleSessions: 0,
            },
          ],
          rule: null,
          onLimit: "fallover",
          list: [],
          pools: [],
          sessions: [
            {
              sessionKey: "agent:agy-pc:acp:demo1",
              label: "Refactor Accounts & Pools UI",
              state: "running",
              mode: "persistent",
              liveTurn: true,
              lastActivityAt: FIXED_NOW - 3 * 60_000,
              accounts: [],
            },
          ],
          now: FIXED_NOW,
        });
      }
      return ok({
        harness,
        scope: `harness:${harness}`,
        transportMode: "endpoint-routed",
        poolId: poolsMode === "multi" ? "studio" : "default",
        poolName: poolsMode === "multi" ? "Studio" : "Default Pool",
        routingProfile: "claude-code",
        profile: "claude-code",
        rule: {
          id: `harness-${harness}`,
          enabled: true,
          when: [{ provider: "scope", value: `harness:${harness}` }],
          use: { models: ["anthropic/claude-opus-5-5[high]", "anthropic/claude-sonnet-5"] },
        },
        onLimit: "fallover",
        readyAccounts: [
          {
            profileId: "anthropic:work",
            provider: "anthropic",
            label: "Claude Work",
            planLabel: "Claude Max",
            phrase: "in_your_plan",
            state: "ready",
          },
          {
            profileId: "via:cliproxy:a1",
            provider: "anthropic",
            label: "Claude Shared",
            planLabel: "Claude Max 20x",
            viaLabel: "CLIProxyAPI",
            phrase: "in_your_plan",
            state: "cooling",
            restingUntil: FIXED_NOW + 42 * 60_000,
            reason: "5h-limit",
          },
          {
            profileId: "openai-codex:main",
            provider: "openai-codex",
            label: "ChatGPT Main",
            planLabel: "ChatGPT Pro",
            phrase: "in_your_plan",
            state: "ready",
          },
        ],
        list: [],
        pools: [],
        sessions: [
          {
            sessionKey: "agent:claude:acp:demo1",
            label: "Build unified routing tests",
            state: "running",
            mode: "persistent",
            liveTurn: true,
            lastActivityAt: FIXED_NOW - 4 * 60_000,
            accounts: [{ provider: "anthropic", profileId: "anthropic:work" }],
          },
        ],
        settings: {
          maker: "Anthropic",
          reporting: {
            on: false,
            source: "default",
            switches: "DISABLE_TELEMETRY=1, DO_NOT_TRACK=1",
            alsoStops: "Also stops its auto-update and release notes.",
            sources: [],
          },
        },
        now: FIXED_NOW,
      });
    }
    if (method === "endpoints.list") {
      return ok({
        endpoints: [
          {
            id: "openai",
            label: "OpenAI-compatible",
            wire: "openai",
            translate: true,
            scope: "completions",
            enabled: true,
            modelCount: 42,
            basePath: "/proxy/openai/v1",
            completionsPath: "/proxy/openai/v1/chat/completions",
            modelsPath: "/proxy/openai/v1/models",
          },
          {
            id: "anthropic",
            label: "Anthropic-compatible (Claude models)",
            wire: "anthropic",
            translate: false,
            scope: "completions",
            enabled: true,
            modelCount: 8,
            basePath: "/proxy/anthropic",
            messagesPath: "/proxy/anthropic/v1/messages",
            modelsPath: "/proxy/anthropic/v1/models",
          },
        ],
      });
    }
    if (method === "harnesses.settings.set") {
      return ok({ ok: true });
    }
    if (method === "memory.accounts.list") {
      return ok({ accounts: [] });
    }
    return origRequest(method, reqParams);
  };

  (base as unknown as { request: typeof patchedRequest; httpBaseUrl: string }).request = patchedRequest;
  (base as unknown as { httpBaseUrl: string }).httpBaseUrl = "https://mai.example.test";
  return base;
}

const gateway = createP32Gateway();
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

const initialEntry =
  screenMode === "harnesses"
    ? "/admin/harnesses"
    : screenMode === "antigravity"
      ? "/admin/harnesses/antigravity"
      : screenMode === "endpoints"
        ? "/admin/harnesses?tab=endpoints"
        : "/admin/accounts";

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <GatewayContext.Provider value={{ client: gateway, status: "connected", error: null }}>
        <TooltipProvider>
          <HeaderSearchProvider>
            <SiteAssistProvider>
              <MemoryRouter initialEntries={[initialEntry]}>
                <div className="min-h-dvh bg-background text-foreground">
                  <Routes>
                    <Route path="/admin/accounts" element={<AdminAccounts />} />
                    <Route path="/admin/harnesses" element={<AdminHarnesses />} />
                    <Route path="/admin/harnesses/:harness" element={<AdminHarnesses />} />
                  </Routes>
                </div>
                <Toaster />
              </MemoryRouter>
            </SiteAssistProvider>
          </HeaderSearchProvider>
        </TooltipProvider>
      </GatewayContext.Provider>
    </QueryClientProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
