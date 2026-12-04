/**
 * P4-2 visual verification gallery:
 * - `?view=tiles` renders the header's `ProviderStatusIndicator` with direct and `via CLIProxyAPI` accounts
 *   side-by-side (clean tile faces, never merged, `Through CLIProxyAPI` in the detail popup only).
 * - `?view=modal` opens the floating two-column `ConnectedProviderDetailModal` for a `via CLIProxyAPI` account
 *   showing `Through CLIProxyAPI`, usage bars, billing, Used-for with D-1204 "Plan, can cost extra" + Allow,
 *   `Managed in CLIProxyAPI`, and Clear cooldown -> `routerHolds` confirm flow.
 *
 * Nothing here ships; run on a browser runner (`RUN_ON_IMAGE=browser`).
 */
/* eslint-disable react-refresh/only-export-components -- gallery entry */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { ConnectedProviderDetailModal } from "../src/components/provider-detail/ConnectedProviderDetailModal";
import { ProviderStatusIndicator } from "../src/components/shell/provider-status/ProviderStatusIndicator";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const VIEW = params.get("view") ?? "tiles";
const NOW = Date.now();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const ANTHROPIC_LINKS = {
  models: "https://platform.claude.com/docs/en/models/overview",
  pricing: "https://platform.claude.com/docs/en/about-claude/pricing",
  status: "https://status.claude.com/",
  terms: "https://www.anthropic.com/legal/consumer-terms",
};

const OPENAI_LINKS = {
  status: "https://status.openai.com/",
  pricing: "https://openai.com/api/pricing/",
};

const ACCOUNTS = [
  {
    id: "anthropic:personal",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    customName: "Personal",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    account: {
      provider: "anthropic",
      profileSource: "oauth",
      email: "frank@example.com",
      name: "Alex Morgan",
      planLabel: "Claude Max",
      orgName: "Personal",
      rateTier: "default_claude_max_5x",
      fetchedAt: NOW - 5 * MINUTE,
      details: { subscriptionStatus: "active", billingType: "stripe_subscription", hasExtraUsageEnabled: false },
    },
    catalogueLinks: ANTHROPIC_LINKS,
  },
  {
    id: "anthropic:via:cliproxy:a1",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    customName: "Studio Max",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    paidExtra: true,
    billingPhrase: "plan_can_cost_extra",
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "a1",
      label: "CLIProxyAPI",
    },
    account: {
      provider: "anthropic",
      profileSource: "oauth",
      email: "studio@example.com",
      name: "Studio Account",
      planLabel: "Claude Max 20x",
      orgName: "Studio Team",
      rateTier: "default_claude_max_20x",
      accountId: "4f6b2c1e-9a3d-4e8b-b1f2-7c0d5e6a9b81",
      fetchedAt: NOW - 4 * MINUTE,
      details: {
        subscriptionStatus: "active",
        organizationType: "claude_max",
        billingType: "stripe_subscription",
        hasExtraUsageEnabled: true,
        application: "Claude Code",
      },
    },
    catalogueAccount: {
      plan: "oauth",
      billingNote: "A Claude Pro or Max sign-in uses your plan's usage limits. Paid extra usage applies when enabled.",
    },
    catalogueLinks: ANTHROPIC_LINKS,
  },
  {
    id: "anthropic:via:cliproxy:a2",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    customName: "Research",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a2",
      ref: "a2",
      label: "CLIProxyAPI",
    },
    account: {
      provider: "anthropic",
      profileSource: "oauth",
      email: "research@example.com",
      planLabel: "Claude Pro",
      fetchedAt: NOW - 8 * MINUTE,
    },
    catalogueLinks: ANTHROPIC_LINKS,
  },
  {
    id: "openai-codex:via:cliproxy:x1",
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    customName: "Codex Team",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "x1",
      ref: "x1",
      label: "CLIProxyAPI",
    },
    account: {
      provider: "openai-codex",
      profileSource: "oauth",
      email: "codex@example.com",
      planLabel: "ChatGPT Plus",
      fetchedAt: NOW - 6 * MINUTE,
      details: { planType: "plus" },
    },
    catalogueLinks: OPENAI_LINKS,
  },
  {
    id: "google-antigravity:via:cliproxy:g1",
    provider: "google-antigravity",
    source: "profile",
    type: "oauth",
    customName: "AG Main",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "g1",
      ref: "g1",
      label: "CLIProxyAPI",
    },
    account: {
      provider: "google-antigravity",
      profileSource: "oauth",
      email: "ag@example.com",
      planLabel: "Google AI Ultra",
      fetchedAt: NOW - 9 * MINUTE,
    },
  },
];

const USAGE_SNAPSHOTS = [
  {
    provider: "anthropic",
    displayName: "Claude",
    profileId: "anthropic:personal",
    accountLabel: "Personal",
    plan: "Claude Max",
    status: "active",
    observedAt: NOW - 4 * MINUTE,
    lastSuccessAt: NOW - 4 * MINUTE,
    nextRefreshAt: NOW + 6 * MINUTE,
    windows: [
      { label: "5h", usedPercent: 14, resetAt: NOW + 3 * HOUR + 40 * MINUTE },
      { label: "Week", usedPercent: 48, resetAt: NOW + 4 * DAY },
    ],
  },
  {
    provider: "anthropic",
    displayName: "Claude",
    profileId: "anthropic:via:cliproxy:a1",
    accountLabel: "Studio Max",
    plan: "Claude Max 20x",
    viaLabel: "CLIProxyAPI",
    status: "active",
    observedAt: NOW - 4 * MINUTE,
    lastSuccessAt: NOW - 4 * MINUTE,
    nextRefreshAt: NOW + 6 * MINUTE,
    windows: [
      { label: "5h", usedPercent: 28, resetAt: NOW + 2 * HOUR + 15 * MINUTE },
      { label: "Week", usedPercent: 52, resetAt: NOW + 3 * DAY },
    ],
    extraUsage: { enabled: true, canServe: true, usedPercent: 18, usedCredits: 9.0, monthlyLimit: 50, currency: "USD" },
  },
  {
    provider: "anthropic",
    displayName: "Claude",
    profileId: "anthropic:via:cliproxy:a2",
    accountLabel: "Research",
    plan: "Claude Pro",
    viaLabel: "CLIProxyAPI",
    status: "cooling",
    externalCooldown: { until: NOW + 45 * MINUTE, reason: "rate_limit" },
    observedAt: NOW - 4 * MINUTE,
    lastSuccessAt: NOW - 4 * MINUTE,
    nextRefreshAt: NOW + 6 * MINUTE,
    windows: [
      { label: "5h", usedPercent: 100, resetAt: NOW + 45 * MINUTE },
      { label: "Week", usedPercent: 74, resetAt: NOW + 2 * DAY },
    ],
  },
  {
    provider: "openai-codex",
    displayName: "ChatGPT",
    profileId: "openai-codex:via:cliproxy:x1",
    accountLabel: "Codex Team",
    plan: "ChatGPT Plus",
    viaLabel: "CLIProxyAPI",
    status: "active",
    observedAt: NOW - 4 * MINUTE,
    lastSuccessAt: NOW - 4 * MINUTE,
    nextRefreshAt: NOW + 6 * MINUTE,
    windows: [
      { label: "5h", usedPercent: 22, resetAt: NOW + 4 * HOUR },
      { label: "Week", usedPercent: 37, resetAt: NOW + 5 * DAY },
    ],
  },
  {
    provider: "google-antigravity",
    displayName: "Antigravity",
    profileId: "google-antigravity:via:cliproxy:g1",
    accountLabel: "AG Main",
    plan: "Google AI Ultra",
    viaLabel: "CLIProxyAPI",
    status: "active",
    observedAt: NOW - 4 * MINUTE,
    lastSuccessAt: NOW - 4 * MINUTE,
    nextRefreshAt: NOW + 6 * MINUTE,
    windows: [{ label: "5h", usedPercent: 42, resetAt: NOW + 3 * HOUR }],
  },
];

function usedForAnswer(profileId: string) {
  if (profileId === "anthropic:via:cliproxy:a1") {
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
          position: 1,
          decidedBy: "nothing",
        },
        {
          kind: "image-description",
          place: "not_routable",
          routable: false,
          phrase: "plan_can_cost_extra",
          canBill: true,
          why: "needs_ok",
          decidedBy: "nothing",
        },
      ],
    };
  }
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
        position: 1,
        decidedBy: "nothing",
      },
    ],
  };
}

function answer(method: string, request: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return {
        providers: ACCOUNTS,
        accountOrder: {
          anthropic: ["anthropic:personal", "anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
          "openai-codex": ["openai-codex:via:cliproxy:x1"],
          "google-antigravity": ["google-antigravity:via:cliproxy:g1"],
        },
      };
    case "usage.status":
      return {
        updatedAt: NOW - 4 * MINUTE,
        providers: USAGE_SNAPSHOTS,
      };
    case "cooldowns.list":
      return {
        cooldowns: [
          {
            profileId: "anthropic:via:cliproxy:a2",
            provider: "anthropic",
            label: "Research",
            until: NOW + 45 * MINUTE,
            reason: "rate_limit",
          },
        ],
      };
    case "cooldowns.clear": {
      const profileId = typeof request.profileId === "string" ? request.profileId : "anthropic:via:cliproxy:a1";
      if (request.confirm === true) {
        return { ok: true, cleared: [profileId], routerHolds: [] };
      }
      return {
        ok: true,
        cleared: [profileId],
        routerHolds: [
          {
            profileId,
            routerStillHolding: true,
            retryAt: NOW + 90 * MINUTE,
            note: "CLIProxyAPI still holds a rate-limit pause for this account.",
            requiresConfirm: true,
          },
        ],
      };
    }
    case "providers.health":
      return { updatedAt: NOW, issues: [] };
    case "providers.usedFor":
      return usedForAnswer(typeof request.profileId === "string" ? request.profileId : "");
    case "routing.get":
      return { table: { providerOrder: ["anthropic", "openai-codex", "google-antigravity"] } };
    case "usage.clients":
      return { clients: [] };
    case "debug.session.tokenUsage":
      return { windows: [] };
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

function Page() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);

  if (VIEW === "modal") {
    return (
      <div className="page-backdrop min-h-screen bg-background text-foreground">
        <ConnectedProviderDetailModal
          open
          onOpenChange={() => {}}
          providerId="anthropic"
          profileId="anthropic:via:cliproxy:a1"
          title="Claude"
          planTier="Claude Max 20x"
          cooldown={{
            profileId: "anthropic:via:cliproxy:a1",
            provider: "anthropic",
            label: "Studio Max",
            until: NOW + 90 * MINUTE,
            reason: "rate_limit",
          }}
          nowMs={NOW}
        />
      </div>
    );
  }

  return (
    <div className="page-backdrop min-h-screen bg-background text-foreground">
      <div data-gallery-corner style={{ position: "fixed", top: 10, right: 12, display: "flex", gap: 8 }}>
        <ProviderStatusIndicator variant="corner" />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <SiteAssistProvider>
        <TooltipProvider>
          <MemoryRouter initialEntries={["/"]}>
            <Page />
          </MemoryRouter>
        </TooltipProvider>
      </SiteAssistProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);
