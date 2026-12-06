/**
 * Real-component visual verification gallery for Use in Arc (T-1206 steps 5 & 6).
 * Covers Accounts & Pools, all Account Detail modal states (on with warning-without-off-default,
 * off-by-default with confirm + computer overlap + Pause in router, Paused in router + Resume,
 * machine sign-in read-only, router connection window), Pool Settings modal, Routing & Models
 * (Default order, Also used automatically, What decides trace), Picker all-off empty state,
 * and Endpoint Harness preview — in light and dark themes.
 */
/* eslint-disable react-refresh/only-export-components -- gallery entry renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { ModelPickerModal } from "../src/components/ModelPickerModal";
import { ModelRoutingEditor } from "../src/components/ModelRoutingEditor";
import { AlsoUsedAutomatically } from "../src/components/settings/AlsoUsedAutomatically";
import { PoolSettingsModal } from "../src/components/settings/pools/PoolSettingsModal";
import { ProvidersSection } from "../src/components/settings/ProvidersSection";
import { WhatDecidesTrace } from "../src/components/settings/WhatDecidesTrace";
import { buildWhatDecidesTrace } from "../src/components/settings/what-decides-trace";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import type { GatewayClient } from "../src/gateway/client";
import type { HarnessPoolView } from "../src/gateway/harnessPool";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import type { ChatModelRow } from "../src/lib/chatModelSwitches";
import type { ModelChoice, ProviderMeta } from "../src/monitors/hooks";
import { HarnessPoolBindingSection } from "../src/pages/admin/harnesses/HarnessPoolBindingSection";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const VIEW = params.get("view") ?? "accounts";
const NOW = Date.now();
const HOUR = 3_600_000;

const ROUTER_ID = "cliproxy:default";
const CLAUDE_D1 = "anthropic:via:cliproxy:d1";
const AGY_D1 = "google-antigravity:via:cliproxy:a2";
const AGY_PAUSED = "google-antigravity:via:cliproxy:a3";
const AGY_PC = "google-antigravity:node-host.example.com";
const CLAUDE_FRANK = "anthropic:frank";
const CODEX_SENT = "openai-codex:sent";
const OPENAI_OFF = "openai:timed";
const XAI_SIGNED_OUT = "xai:signedout";
const AGY_SUSPENDED = "google-antigravity:via:cliproxy:a8";

const PROVIDERS: Array<{ id: string } & Record<string, unknown>> = [
  {
    id: ROUTER_ID,
    provider: "cliproxy",
    source: "profile",
    type: "api_key",
    customName: "CLIProxyAPI",
    baseUrl: "http://127.0.0.1:8317",
    routerType: "cliproxy",
    uses: { arc: { allowed: false, default: "off" } },
    account: { provider: "cliproxy", profileSource: "api_key" },
  },
  {
    id: CLAUDE_D1,
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    customName: "D1",
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "d1", ref: "claude-d1", label: "CLIProxyAPI" },
    uses: {
      arc: {
        allowed: true,
        default: "on",
        warning:
          "Consumer sign-ins carry extra terms limits for automated access. Prefer an API key for heavy unattended runs.",
        warningLinks: { label: "Vendor terms", urls: ["https://www.anthropic.com/legal/consumer-terms"] },
        checkedAt: "2026-12",
      },
      agents: { allowed: true, default: "on" },
      unattended: { allowed: true, default: "on" },
      others: { allowed: false, default: "off" },
    },
    training: {
      trains: "if_on",
      setting: "Settings > Privacy > Help improve Claude",
      steps: ["Open claude.ai and go to Settings > Privacy.", "Switch off 'Help improve Claude'."],
      link: "https://claude.ai/settings/data-privacy-controls",
      checkedAt: "2026-12",
    },
    account: {
      provider: "anthropic",
      profileSource: "oauth",
      email: "d1-claude@example.com",
      planLabel: "Claude Max",
      fetchedAt: NOW - 4 * 60_000,
    },
  },
  {
    id: AGY_D1,
    provider: "google-antigravity",
    source: "profile",
    type: "oauth",
    customName: "D1",
    routable: false,
    accountKind: "subscription",
    accountPlan: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a2", ref: "agy-d1", label: "CLIProxyAPI" },
    uses: {
      arc: {
        allowed: false,
        default: "off",
        warning:
          "Google's Antigravity terms allow this sign-in only in the official app. Reusing it through a router or automated tools can suspend the account.",
        warningLinks: { label: "Google FAQ", urls: ["https://antigravity.google.com/docs/faq"] },
        checkedAt: "2026-12",
      },
      agents: { allowed: false, default: "off" },
      unattended: { allowed: false, default: "off" },
      others: { allowed: false, default: "off" },
    },
    training: {
      trains: "yes",
      setting: "Antigravity > Settings > Data & Privacy",
      steps: ["Open Antigravity on your computer.", "Open Settings > Data & Privacy and opt out of model improvement."],
      link: "https://myaccount.google.com/data-and-privacy",
      checkedAt: "2026-12",
    },
    account: {
      provider: "google-antigravity",
      profileSource: "oauth",
      email: "d1-shared@example.com",
      planLabel: "AI Pro",
      fetchedAt: NOW - 10 * 60_000,
    },
  },
  {
    id: AGY_PAUSED,
    provider: "google-antigravity",
    source: "profile",
    type: "oauth",
    customName: "Backup",
    routable: false,
    accountKind: "subscription",
    accountPlan: true,
    routerPaused: true,
    disabledInRouter: true,
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a3", ref: "agy-bak", label: "CLIProxyAPI" },
    uses: {
      arc: {
        allowed: false,
        default: "off",
        warning: "Using this sign-in outside its official app risks suspension.",
        checkedAt: "2026-12",
      },
    },
    account: {
      provider: "google-antigravity",
      profileSource: "oauth",
      email: "backup@example.com",
      fetchedAt: NOW - 15 * 60_000,
    },
  },
  {
    id: AGY_PC,
    provider: "google-antigravity",
    source: "profile",
    type: "machine",
    customName: "D1 PC",
    accountKind: "subscription",
    machineSignIn: {
      nodeId: "node-host.example.com",
      computerName: "host.example.com-wsl",
      email: "d1-shared@example.com",
      status: "signed-in",
      statusAt: NOW - 3 * 60_000,
      plan: "AI Pro",
      onlyHarness: "antigravity",
    },
    account: {
      provider: "google-antigravity",
      profileSource: "machine",
      email: "d1-shared@example.com",
      fetchedAt: NOW - 3 * 60_000,
    },
  },
  {
    id: CLAUDE_FRANK,
    provider: "anthropic",
    source: "profile",
    type: "api_key",
    customName: "Frank API",
    routable: false,
    accountKind: "api",
    uses: {
      arc: { allowed: true, default: "on" },
      unattended: { allowed: true, default: "on" },
      others: { allowed: true, default: "on" },
    },
    training: {
      trains: "no",
      link: "https://www.anthropic.com/legal/commercial-terms",
      checkedAt: "2026-12",
    },
    account: { provider: "anthropic", profileSource: "api_key", fetchedAt: NOW - 8 * 60_000 },
  },
  {
    id: CODEX_SENT,
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    customName: "SENT",
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    uses: { arc: { allowed: true, default: "on" } },
    account: {
      provider: "openai-codex",
      profileSource: "oauth",
      email: "sent@example.com",
      planLabel: "ChatGPT Plus",
      fetchedAt: NOW - 6 * 60_000,
    },
  },
  {
    id: OPENAI_OFF,
    provider: "openai",
    source: "profile",
    type: "api_key",
    customName: "Key Off",
    routable: true,
    accountKind: "api",
    operatorDisabled: { until: NOW + 3 * HOUR, at: NOW - 10 * 60_000 },
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "openai", profileSource: "api_key", fetchedAt: NOW - 9 * 60_000 },
  },
  {
    id: XAI_SIGNED_OUT,
    provider: "xai",
    source: "profile",
    type: "oauth",
    customName: "Grok",
    routable: true,
    accountKind: "subscription",
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "xai", profileSource: "oauth", email: "grok@example.com", fetchedAt: NOW - 20 * 60_000 },
  },
  {
    id: AGY_SUSPENDED,
    provider: "google-antigravity",
    source: "profile",
    type: "oauth",
    customName: "D2",
    routable: false,
    accountKind: "subscription",
    via: { adapter: "cliproxy", connectionProfileId: ROUTER_ID, prefix: "a8", ref: "agy-d2", label: "CLIProxyAPI" },
    disabledInRouter: true,
    suspendedByProvider: { appealUrl: "https://antigravity.google.com/appeal" },
    uses: { arc: { allowed: true, default: "on" } },
    account: { provider: "google-antigravity", profileSource: "oauth", email: "d2@example.com", fetchedAt: NOW - 12 * 60_000 },
  },
];

const COOLDOWNS = [
  { profileId: CODEX_SENT, provider: "openai-codex", label: "SENT", until: NOW + 2 * HOUR, reason: "rate_limit", scope: "account" },
  { profileId: XAI_SIGNED_OUT, provider: "xai", label: "Grok", until: NOW + 4 * HOUR, reason: "auth_permanent", scope: "account" },
];

const ROUTING_MODELS: ModelChoice[] = [
  {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    provider: "anthropic",
    connected: true,
    billing: "in_your_plan",
    verdict: { pickable: true, enabled: true, automatic: true, canBill: false, billingPhrase: "in_your_plan", reason: "ok", explanation: "" },
  },
  {
    id: "claude-haiku-4-5",
    name: "Claude Haiku 4.5",
    provider: "anthropic",
    connected: true,
    billing: "in_your_plan",
    verdict: { pickable: true, enabled: true, automatic: true, canBill: false, billingPhrase: "in_your_plan", reason: "ok", explanation: "" },
  },
  {
    id: "gemini-3-pro",
    name: "Gemini 3 Pro",
    provider: "google-antigravity",
    connected: true,
    billing: "in_your_plan",
    verdict: { pickable: false, enabled: false, automatic: false, canBill: false, billingPhrase: "in_your_plan", reason: "not_used_in_arc", explanation: "Not used in Arc" },
  },
];

const ROUTING_PROVIDERS: ProviderMeta[] = [
  { id: CLAUDE_D1, provider: "anthropic", source: "profile", customName: "D1", accountKind: "subscription", billing: "in_your_plan", uses: { arc: { allowed: true, default: "on" } } },
  { id: AGY_D1, provider: "google-antigravity", source: "profile", customName: "D1", accountKind: "subscription", billing: "in_your_plan", uses: { arc: { allowed: false, default: "off" } } },
];

const HARNESS_VIEW: HarnessPoolView = {
  harness: "opencode",
  scope: "harness:opencode",
  transportMode: "endpoint-routed",
  poolId: "default",
  poolName: "Default Pool",
  routingProfile: "opencode",
  readyAccounts: [
    { profileId: CLAUDE_D1, provider: "anthropic", label: "D1", viaLabel: "CLIProxyAPI", phrase: "in_your_plan", state: "ready" },
    { profileId: AGY_D1, provider: "google-antigravity", label: "D1", viaLabel: "CLIProxyAPI", phrase: "in_your_plan", state: "not-used-in-arc", reason: "not_used_in_arc" },
    { profileId: CODEX_SENT, provider: "openai-codex", label: "SENT", phrase: "in_your_plan", state: "cooling", restingUntil: NOW + 2 * HOUR, reason: "rate_limit" },
  ],
  rule: null,
  onLimit: "fallover",
  list: [],
  pools: [],
  sessions: [],
  now: NOW,
};

function answer(method: string, request: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return { providers: PROVIDERS, accountOrder: {} };
    case "providers.usedFor": {
      const pid = String(request.profileId ?? "");
      if (pid === CLAUDE_FRANK) {
        return {
          profileId: pid,
          stepOpen: false,
          rows: [
            { kind: "chat", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, why: "plan_covers", coveredBy: [CLAUDE_D1] },
            { kind: "transcription", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, why: "placed_off" },
          ],
        };
      }
      return {
        profileId: pid,
        stepOpen: false,
        rows: [
          { kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false, position: 1 },
          { kind: "pdf-reading", place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false, why: "placed_off" },
        ],
      };
    }
    case "cooldowns.list":
      return { cooldowns: COOLDOWNS };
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
        pools: [{ id: "default", name: "Default Pool", isDefault: true, accountOrder: [CLAUDE_D1, AGY_D1, CODEX_SENT], disabledKinds: {}, strategy: { kind: "inherit" } }],
      };
    case "routing.profiles.list":
      return { profiles: [{ id: "opencode", label: "OpenCode", builtIn: true }] };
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
            profileId: CLAUDE_D1,
            displayName: "D1",
            plan: "Claude Max",
            windows: [{ label: "5-hour", usedPercent: 34, resetAt: NOW + 3 * HOUR }],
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
  return own === undefined ? shellRequest(method, request ?? {}) : ({ type: "res", id: method, ok: true, payload: own } as ResponseFrame);
}) as GatewayClient["request"];

function Page() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);

  if (VIEW === "pool-modal") {
    return (
      <div className="min-h-screen bg-background text-foreground">
        <PoolSettingsModal
          open
          mode="create"
          defaultName="Studio Pool"
          accounts={[
            { id: CLAUDE_D1, name: "D1 (Claude)", logoId: "anthropic", tag: "Claude · via CLIProxyAPI", billing: "in_your_plan", status: { nowMs: NOW } },
            { id: AGY_D1, name: "D1 (Antigravity)", logoId: "google-antigravity", tag: "Antigravity · via CLIProxyAPI", billing: "in_your_plan", status: { notUsedInArc: true, nowMs: NOW } },
            { id: AGY_PAUSED, name: "Backup", logoId: "google-antigravity", tag: "Antigravity · via CLIProxyAPI", billing: "in_your_plan", status: { routerPaused: true, nowMs: NOW } },
            { id: CODEX_SENT, name: "SENT", logoId: "openai-codex", tag: "ChatGPT · Direct", billing: "in_your_plan", status: { cooldown: { until: NOW + 2 * HOUR, reason: "rate_limit" }, nowMs: NOW } },
            { id: OPENAI_OFF, name: "Key Off", logoId: "openai", tag: "OpenAI · Direct", billing: "pay_per_use", status: { operatorDisabled: { until: NOW + 3 * HOUR }, nowMs: NOW } },
            { id: CLAUDE_FRANK, name: "Frank API", logoId: "anthropic", tag: "Claude · Direct", billing: "pay_per_use", status: { onlyWhenPicked: true, nowMs: NOW } },
            { id: XAI_SIGNED_OUT, name: "Grok", logoId: "xai", tag: "xAI · Direct", billing: "in_your_plan", status: { signedOut: true, nowMs: NOW } },
            { id: AGY_SUSPENDED, name: "D2", logoId: "google-antigravity", tag: "Antigravity · via CLIProxyAPI", billing: "in_your_plan", status: { suspendedByProvider: { appealUrl: "https://antigravity.google.com/appeal" }, nowMs: NOW } },
          ]}
          profiles={[]}
          onOpenChange={() => {}}
          onSave={() => {}}
        />
      </div>
    );
  }

  if (VIEW === "routing") {
    const trace = buildWhatDecidesTrace({
      route: {
        primary: { provider: "anthropic", model: "claude-sonnet-4-6" },
        fallbacks: [],
        source: "default",
        dropped: [
          { ref: `google-antigravity/gemini-3-pro@${AGY_D1}`, reason: "not_used_in_arc" },
          { ref: "anthropic/claude-haiku-4-5", reason: "model_not_routable" },
        ],
      },
      table: {},
      pools: [],
      connectedModels: ROUTING_MODELS,
      connectedProviders: ROUTING_PROVIDERS,
      unavailable: [],
    });
    return (
      <div className="min-h-screen bg-background text-foreground">
        <div data-gallery-page="routing" style={{ maxWidth: 820, margin: "0 auto", padding: "24px 16px" }} className="space-y-6">
          <ModelRoutingEditor
            label="Default order & rules"
            modelList={[
              `anthropic/claude-sonnet-4-6@${CLAUDE_D1}`,
              `google-antigravity/gemini-3-pro@${AGY_D1}`,
              "anthropic/claude-haiku-4-5",
            ]}
            onChange={() => {}}
            connectedModels={ROUTING_MODELS}
            connectedProviders={ROUTING_PROVIDERS}
            chainKind="rule"
            switches={{ allowed: new Set(), blocked: new Set(["anthropic/claude-haiku-4-5"]) }}
            onSetSwitch={async () => true}
          />
          <AlsoUsedAutomatically
            models={ROUTING_MODELS as ChatModelRow[]}
            accounts={ROUTING_PROVIDERS}
            defaultOrderKeys={new Set(["anthropic/claude-sonnet-4-6"])}
            switches={{ allowed: new Set(), blocked: new Set(["anthropic/claude-haiku-4-5"]) }}
            onSetSwitch={async () => true}
            onSetAccountChat={async () => true}
          />
          <WhatDecidesTrace trace={trace} />
        </div>
      </div>
    );
  }

  if (VIEW === "picker-empty") {
    return (
      <div className="min-h-screen bg-background text-foreground">
        <ModelPickerModal
          models={[ROUTING_MODELS[2]]}
          connectedProviders={[ROUTING_PROVIDERS[1]]}
          currentModel={undefined}
          onSelect={() => {}}
          onClose={() => {}}
        />
      </div>
    );
  }

  if (VIEW === "harness") {
    return (
      <div className="min-h-screen bg-background text-foreground">
        <div data-gallery-page="harness" style={{ maxWidth: 820, margin: "0 auto", padding: "24px 16px" }}>
          <HarnessPoolBindingSection view={HARNESS_VIEW} now={NOW} reload={async () => true} />
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <div data-gallery-page="accounts" style={{ maxWidth: 820, margin: "0 auto", padding: "24px 16px" }}>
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
            <ProjectProvider>
              <Page />
            </ProjectProvider>
          </MemoryRouter>
        </TooltipProvider>
      </SiteAssistProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);
