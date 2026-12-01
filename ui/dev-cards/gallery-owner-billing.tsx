/**
 * Offline gallery for A-1129-01 (owner-only billing setting and per-model
 * overrides on routers and custom connections, D-1130):
 * 1. Accounts page (`ProvidersSection`) with:
 *    - A router connection (`openrouter:default`) set to Flat rate with a
 *      per-model Pay per use override and a Free override.
 *    - A custom connection (`my-gateway:default`) left Not set (treated as
 *      Pay per use, still kept out of automatic routing).
 *    - A direct provider (`anthropic:default`) with no owner-billing control.
 * 2. Model-row surface (`AlsoUsedAutomatically`) showing the router's
 *    "Mixed billing" header and individual "In your plan", "Free", and
 *    "Pay per use" chips on model rows.
 *
 * 3. T-d2857f130598: the router's connection default was set by an agent's
 *    confirmed `providers` set_billing, so its line reads "by an agent, confirmed".
 * 4. T-763d03a052cd: removing the custom connection's last account answers
 *    `references_left` until the list is acknowledged, so the page asks with
 *    the counted list (`gallery-disconnect-references.shoot.mjs`).
 *
 * Served by `vite` from `ui/` at `/dev-cards/gallery-owner-billing.html` and
 * shot by `gallery-owner-billing.shoot.mjs` on a runner (`RUN_ON_IMAGE=browser`).
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Plug } from "lucide-react";
import "../src/index.css";
import PageHeader from "../src/components/PageHeader";
import { ProvidersSection } from "../src/components/settings/ProvidersSection";
import { AlsoUsedAutomatically } from "../src/components/settings/AlsoUsedAutomatically";
import { ProviderAddButton, ProviderAddTriggerProvider, useAccountCount } from "../src/components/settings/provider-add-trigger";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import type { ChatModelRow } from "../src/lib/chatModelSwitches";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);

type BillingEntry = {
  mode: "pay_per_use" | "flat_rate" | "free";
  by: "operator" | "agent";
  at: string;
  session?: string;
  reason?: string;
  allowedBy?: "operator";
};
type MutableOwnerBilling = {
  configurable: true;
  default?: BillingEntry;
  models: Record<string, BillingEntry>;
  cleared?: { by: "agent"; at: string; session: string; reason?: string };
};

const ownerBillingByProfile: Record<string, MutableOwnerBilling> = {
  "openrouter:default": {
    configurable: true,
    default: {
      mode: "flat_rate",
      by: "agent",
      at: "2026-11-30T08:00:00Z",
      session: "agent:main:main",
      reason: "The router runs on the owner's subscriptions.",
      allowedBy: "operator",
    },
    models: {
      "openai/gpt-5": { mode: "pay_per_use", by: "operator", at: "2026-11-30T08:05:00Z" },
      "qwen/qwen3-coder:free": {
        mode: "free",
        by: "agent",
        at: "2026-11-30T08:06:00Z",
        session: "agent:main:main",
        reason: "OpenRouter lists this model as free.",
        allowedBy: "operator",
      },
    },
  },
  "my-gateway:default": {
    configurable: true,
    models: {},
    cleared: { by: "agent", at: "2026-11-30T09:00:00Z", session: "agent:main:main", reason: "Back to per use." },
  },
};

const PROVIDERS: Array<{ id: string } & Record<string, unknown>> = [
  {
    id: "openrouter:default",
    provider: "openrouter",
    source: "profile",
    type: "api_key",
    customName: "Team Router",
    preview: "sk-or-…9f2a",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
  },
  {
    id: "my-gateway:default",
    provider: "my-gateway",
    source: "profile",
    type: "api_key",
    customName: "Lab Custom Endpoint",
    preview: "sk-lab-…4c10",
    providerSwitchedOff: false,
    routable: false,
    accountKind: "api",
  },
  {
    id: "anthropic:default",
    provider: "anthropic",
    source: "profile",
    type: "api_key",
    preview: "sk-ant-…7b3e",
    providerSwitchedOff: false,
    routable: false,
    accountKind: "api",
  },
];

const ROUTER_MODELS: ChatModelRow[] = [
  { provider: "openrouter", id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6", billing: "in_your_plan" },
  { provider: "openrouter", id: "qwen/qwen3-coder:free", name: "Qwen3 Coder Free", billing: "free" },
  { provider: "openrouter", id: "openai/gpt-5", name: "GPT-5", billing: "pay_per_use" },
  { provider: "my-gateway", id: "custom-70b", name: "Custom 70B", billing: "pay_per_use" },
];

function buildProvidersPayload() {
  return PROVIDERS.map((row) => {
    const ob = ownerBillingByProfile[row.id];
    return ob ? { ...row, ownerBilling: ob } : row;
  });
}

function usedFor(profileId: string) {
  if (profileId === "openrouter:default") {
    return {
      profileId,
      stepOpen: false,
      rows: [
        { kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false, decidedBy: "nothing" },
      ],
    };
  }
  return {
    profileId,
    stepOpen: false,
    rows: [
      { kind: "chat", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, decidedBy: "account" },
    ],
  };
}

/** What `onboard.auth.remove` answers for the custom connection's last account while things still name it. */
const DISCONNECT_REFUSAL = {
  refused: true,
  payload: {
    error: "references_left",
    message:
      "1 harness agent, 1 cron job, 4 chats, 9 routing chains and fallbacks and 4 model settings still name my-gateway.",
    check: {
      from: "my-gateway",
      counts: { harnessAgents: 1, cronJobs: 1, chats: 4, routing: 9, settings: 4 },
      total: 19,
      references: [
        { group: "harnessAgents", where: "harness agent coder (my-gateway/custom-70b)" },
        { group: "cronJobs", where: "cron job Morning summary (my-gateway/custom-70b)" },
        { group: "chats", where: "chat agent:main:aa:0000aaaa" },
        { group: "chats", where: "chat route agent:main:aa:0000ffff" },
        { group: "routing", where: "routing rule agent-arc-manager" },
        { group: "routing", where: "routing setting default" },
        { group: "settings", where: "1p.json agents.defaults.model.fallbacks" },
        { group: "settings", where: "1p.json talk.provider" },
        { group: "routing", where: "routing rule agent-fold-manager" },
      ],
      more: 0,
      unread: [],
      fingerprint: "gallery-fp",
    },
  },
};

function answer(method: string, request: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return { providers: buildProvidersPayload(), accountOrder: {} };
    case "routing.get":
      return { table: { providerOrder: ["openrouter", "my-gateway", "anthropic"], rules: [], lists: [] } };
    case "providers.usedFor":
      return usedFor(typeof request.profileId === "string" ? request.profileId : "");
    case "models.list":
      return { models: ROUTER_MODELS };
    case "providers.setBilling": {
      const profileId = String(request.profileId ?? "");
      const current = ownerBillingByProfile[profileId];
      if (!current) return { ok: false };
      if (request.mode === null) {
        delete current.default;
      } else if (request.mode === "pay_per_use" || request.mode === "flat_rate" || request.mode === "free") {
        current.default = { mode: request.mode, by: "operator", at: new Date().toISOString() };
      }
      if (request.clearModelOverrides === true) {
        current.models = {};
      }
      return { profileId, ownerBilling: current };
    }
    case "providers.setModelBilling": {
      const profileId = String(request.profileId ?? "");
      const modelId = String(request.modelId ?? "");
      const current = ownerBillingByProfile[profileId];
      if (!current) return { ok: false };
      if (request.mode === null) {
        delete current.models[modelId];
      } else if (request.mode === "pay_per_use" || request.mode === "flat_rate" || request.mode === "free") {
        current.models[modelId] = { mode: request.mode, by: "operator", at: new Date().toISOString() };
      }
      return { profileId, ownerBilling: current };
    }
    case "config.get":
      return { config: {} };
    case "onboard.auth.remove":
      return request.acknowledgeReferences === DISCONNECT_REFUSAL.payload.check.fingerprint
        ? { ok: true }
        : request.profileId === "my-gateway:default"
          ? DISCONNECT_REFUSAL
          : { ok: true };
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
  if (own === DISCONNECT_REFUSAL) {
    return { type: "res", id: method, ok: false, payload: DISCONNECT_REFUSAL.payload } as ResponseFrame;
  }
  return own === undefined
    ? shellRequest(method, request ?? {})
    : ({ type: "res", id: method, ok: true, payload: own } as ResponseFrame);
}) as GatewayClient["request"];

function Header() {
  const count = useAccountCount();
  return (
    <PageHeader
      icon={Plug}
      title={count === null ? "Accounts" : `Accounts (${count})`}
      description="Connect an account with each AI provider and choose how it bills and what it is used for."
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
      <div data-gallery-page="owner-billing" style={{ maxWidth: 780, margin: "0 auto", padding: "24px 16px" }} className="space-y-8">
        <ProviderAddTriggerProvider>
          <div style={{ marginBottom: 20 }}>
            <Header />
          </div>
          <ProvidersSection />
        </ProviderAddTriggerProvider>
        <div className="border-t border-border pt-6">
          <AlsoUsedAutomatically
            models={ROUTER_MODELS}
            accounts={[
              { id: "openrouter:default", provider: "openrouter", source: "profile", routable: true },
              { id: "my-gateway:default", provider: "my-gateway", source: "profile", routable: false },
            ]}
            defaultOrderKeys={new Set()}
            switches={{ allowed: new Set(), blocked: new Set() }}
            onSetSwitch={async () => true}
            onSetAccountChat={async () => true}
          />
        </div>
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
