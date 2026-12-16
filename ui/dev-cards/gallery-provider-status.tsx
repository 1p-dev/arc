/**
 * The header's provider status panel (`ProviderStatusIndicator`), the real control in a stand-in status corner over a
 * fake gateway, in four sets (`?set=`):
 *
 * - `one`: a single Claude account, named "Work", paused over its weekly limit (the case that stood its cooldown
 *   sentence in a tall column of single words while the panel was as narrow as its tiles);
 * - `two`: that account and a ChatGPT sign-in;
 * - `full`: several Claude accounts (paused, in use, idle, and one near its limit), a ChatGPT sign-in and an xAI sign-in
 *   with tokens counted today, then Background services.
 * - `late`: the full set without the account near its limit, so the paused one is the only warning and comes after
 *   the active accounts, past the strip's first tiles (Frank, 25 Nov 2026: "it's often stuck to the current warning
 *   messaged provider").
 *
 * Each account carries the usage, cooldown, Used for answer and catalogue links a live instance would send. Nothing
 * here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-provider-status.html`. `gallery-provider-status.shoot.mjs` opens the panel and shoots it.
 * `theme=dark` applies the app's theme class.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { ProviderStatusIndicator } from "../src/components/shell/provider-status/ProviderStatusIndicator";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const SET = params.get("set") ?? "full";
const NOW = Date.now();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const PLAN = "in_your_plan";
const EXTRA = "plan_can_cost_extra";

const ANTHROPIC_LINKS = { status: "https://status.anthropic.com/" };
const OPENAI_LINKS = { status: "https://status.openai.com/" };

type Account = {
  id: string;
  provider: string;
  customName?: string;
  account?: Record<string, unknown>;
  catalogueLinks?: Record<string, string>;
  /** Usage windows as `usage.status` reports them; none for a provider counted from the session index. */
  windows?: Array<{
    label: string;
    usedPercent: number;
    resetAt?: number;
    blocked?: boolean;
    retryAt?: number;
    dimensions?: Array<{
      metric: "amount" | "tokens" | "requests";
      currency?: string;
      limit: string;
      used: string;
      remaining: string;
      usedPercent: number;
      blocked?: boolean;
    }>;
  }>;
  /** Plan name directly on the usage snapshot (e.g. Player One Provider's cpa-key-billing plan or "No plan"). */
  usagePlan?: string;
  /** Override displayName on the usage snapshot. */
  usageDisplayName?: string;
  /** Auth profile type for onboard.status ("oauth" | "api_key"). */
  profileType?: "oauth" | "api_key";
  /** Paused until this long from now. */
  pausedFor?: number;
  uses?: Array<[kind: string, phrase: string]>;
  /** Extra usage snapshot fields (a router's `usageKind` and `routerAccounts`). */
  usageExtra?: Record<string, unknown>;
  /** S6 router-derived account facts carried on onboard.status (`cliproxy:<prefix>`). */
  routerAccount?: {
    prefix: string;
    /** The router account's ref (CLIProxyAPI auth_index) the derived profile comes from. */
    ref?: string;
    type?: string;
    label?: string;
    plan?: string;
    disabledInRouter?: true;
    from?: string;
  };
};

function claude(id: string, extra: Partial<Account> & { email: string; plan: string; tier: string; org: string }): Account {
  const { email, plan, tier, org, ...rest } = extra;
  return {
    id,
    provider: "anthropic",
    catalogueLinks: ANTHROPIC_LINKS,
    account: {
      provider: "anthropic",
      profileSource: "oauth",
      email,
      planLabel: plan,
      orgName: org,
      rateTier: tier,
      fetchedAt: NOW - 6 * MINUTE,
      details: { subscriptionStatus: "active", hasExtraUsageEnabled: false },
    },
    uses: [["chat", PLAN], ["image-description", PLAN], ["pdf-reading", PLAN]],
    ...rest,
  };
}

const WORK = claude("anthropic:work", {
  customName: "Work",
  email: "frank@example.com",
  plan: "Claude Max",
  tier: "default_claude_max_20x",
  org: "Main organisation",
  windows: [
    { label: "5h", usedPercent: 13, resetAt: NOW + 3 * HOUR + 27 * MINUTE },
    { label: "Week", usedPercent: 100, resetAt: NOW + DAY + 18 * HOUR + 5 * MINUTE },
    { label: "Fable 5", usedPercent: 100, resetAt: NOW + DAY + 18 * HOUR + 5 * MINUTE },
  ],
  pausedFor: DAY + 18 * HOUR + 5 * MINUTE,
});

const PERSONAL = claude("anthropic:personal", {
  customName: "Personal",
  email: "alex.morgan@example.com",
  plan: "Claude Max",
  tier: "default_claude_max_5x",
  org: "Personal",
  windows: [
    { label: "5h", usedPercent: 4, resetAt: NOW + 4 * HOUR },
    { label: "Week", usedPercent: 56, resetAt: NOW + 3 * DAY },
    { label: "Fable 5", usedPercent: 22, resetAt: NOW + 3 * DAY },
  ],
});

const SIDE = claude("anthropic:side", {
  customName: "Side projects",
  email: "side@example.com",
  plan: "Claude Pro",
  tier: "default_claude_pro",
  org: "Side projects",
  windows: [
    { label: "5h", usedPercent: 0 },
    { label: "Week", usedPercent: 0, resetAt: NOW + 6 * DAY },
  ],
});

const LAB = claude("anthropic:lab", {
  email: "lab@example.com",
  plan: "Claude Pro",
  tier: "default_claude_pro",
  org: "Research lab",
  windows: [
    { label: "5h", usedPercent: 35, resetAt: NOW + 2 * HOUR },
    { label: "Week", usedPercent: 91, resetAt: NOW + 2 * DAY },
  ],
});

const CHATGPT: Account = {
  id: "openai-codex:plus",
  provider: "openai-codex",
  catalogueLinks: OPENAI_LINKS,
  account: {
    provider: "openai-codex",
    profileSource: "oauth",
    email: "frank@example.com",
    planLabel: "ChatGPT Plus",
    fetchedAt: NOW - 12 * MINUTE,
    details: { planType: "plus", emailVerified: true },
  },
  windows: [
    { label: "5h", usedPercent: 31, resetAt: NOW + HOUR + 12 * MINUTE },
    { label: "Week", usedPercent: 18, resetAt: NOW + 5 * DAY },
  ],
  uses: [["chat", PLAN], ["image-generation", EXTRA], ["image-description", PLAN]],
};

const XAI: Account = {
  id: "xai:supergrok",
  provider: "xai",
  account: { provider: "xai", profileSource: "oauth", email: "frank@example.com", planLabel: "SuperGrok", fetchedAt: NOW - 30 * MINUTE },
  uses: [["chat", PLAN], ["image-description", PLAN]],
};

const PLAYER_ONE_ACTIVE: Account = {
  id: "player-one-provider:default",
  provider: "player-one-provider",
  profileType: "api_key",
  usageDisplayName: "Player One",
  usagePlan: "Team Starter",
  usageExtra: { usageKind: "cpa-key-billing" },
  windows: [
    {
      label: "5-hour",
      usedPercent: 72,
      resetAt: NOW + 4 * HOUR,
      dimensions: [
        { metric: "amount", currency: "USD", limit: "10", used: "3.5", remaining: "6.5", usedPercent: 35 },
        { metric: "requests", limit: "500", used: "100", remaining: "400", usedPercent: 20 },
      ],
    },
    { label: "Weekly", usedPercent: 25, resetAt: NOW + 5 * DAY },
  ],
};

const PLAYER_ONE_SECOND_KEY: Account = {
  id: "player-one-provider:work",
  provider: "player-one-provider",
  profileType: "api_key",
  customName: "Work key",
  usageDisplayName: "Player One",
  usagePlan: "Pro",
  usageExtra: { usageKind: "cpa-key-billing" },
  windows: [
    { label: "5-hour", usedPercent: 18, resetAt: NOW + 3 * HOUR },
    { label: "Weekly", usedPercent: 12, resetAt: NOW + 6 * DAY },
  ],
};

const PLAYER_ONE_BLOCKED: Account = {
  id: "player-one-provider:default",
  provider: "player-one-provider",
  profileType: "api_key",
  usageDisplayName: "Player One",
  usagePlan: "Starter",
  usageExtra: { usageKind: "cpa-key-billing" },
  windows: [
    {
      label: "5-hour",
      usedPercent: 100,
      resetAt: NOW + 4 * HOUR,
      blocked: true,
      retryAt: NOW + 4 * HOUR + 5 * MINUTE,
      dimensions: [{ metric: "requests", limit: "200", used: "40", remaining: "160", usedPercent: 20 }],
    },
  ],
};

const PLAYER_ONE_NO_PLAN: Account = {
  id: "player-one-provider:default",
  provider: "player-one-provider",
  profileType: "api_key",
  usageDisplayName: "Player One",
  usagePlan: "No plan",
  usageExtra: { usageKind: "cpa-key-billing" },
  windows: [],
};

const ROUTER_UPSTREAMS = [
  { id: "claude-code", company: "anthropic", kind: "subscription" as const, label: "Claude Code" },
  { id: "codex", company: "openai", kind: "subscription" as const, label: "Codex", plan: "plus" },
  { id: "antigravity", company: "google", kind: "subscription" as const, label: "Antigravity" },
  { id: "grok", company: "xai", kind: "subscription" as const, label: "Grok" },
];

/** A CLIProxyAPI router connection row with its management key linked (no combined tile once derived accounts exist). */
const ROUTER_ACTIVE: Account = {
  id: "cliproxy:default",
  provider: "cliproxy",
  profileType: "api_key",
  usageDisplayName: "CLIProxyAPI",
  windows: [],
  usageExtra: {
    usageKind: "router-accounts",
  },
};

/** A CLIProxyAPI router whose management key was rejected (HTTP 401): surfaces one router-level alert tile. */
const ROUTER_KEY_REJECTED: Account = {
  id: "cliproxy:default",
  provider: "cliproxy",
  profileType: "api_key",
  usageDisplayName: "CLIProxyAPI",
  windows: [],
  usageExtra: {
    usageKind: "router-accounts",
    observedAt: NOW - MINUTE,
    nextRefreshAt: NOW + 24 * HOUR,
    error: "Management key rejected",
    issue: {
      reason: "auth",
      severity: "error",
      title: "Management key rejected",
      message: "CLIProxyAPI rejected the linked management key. Update it in Accounts.",
      action: "review_setup",
      actionLabel: "Open Accounts",
      detail: "HTTP 401",
      attention: true,
    },
    refreshIssue: {
      message: "Management key rejected",
      observedAt: NOW - MINUTE,
      retryAt: NOW + 24 * HOUR,
      issue: {
        reason: "auth",
        severity: "error",
        title: "Management key rejected",
        message: "CLIProxyAPI rejected the linked management key. Update it in Accounts.",
        action: "review_setup",
        actionLabel: "Open Accounts",
        detail: "HTTP 401",
        attention: true,
      },
    },
  },
};

const ROUTER_DERIVED_SIGNED_OUT_STALE: Account = {
  id: "cliproxy:a5",
  provider: "cliproxy",
  profileType: "api_key",
  usageDisplayName: "CLIProxyAPI",
  usagePlan: "Claude Code",
  routerAccount: { prefix: "a5", ref: "c64667cf2554cbd2", type: "claude", label: "claude-expired", plan: "max", from: "cliproxy:default" },
  windows: [
    { label: "5h", usedPercent: 49, resetAt: NOW + 2 * HOUR },
    { label: "Week", usedPercent: 23, resetAt: NOW + 5 * DAY },
  ],
  usageExtra: {
    routerAccountStatus: "needs-sign-in",
    stale: true,
    observedAt: NOW - MINUTE,
    lastSuccessAt: NOW - 11 * MINUTE,
    nextRefreshAt: NOW + 9 * MINUTE,
    error: "Signed out",
    refreshIssue: {
      message: "Signed out",
      observedAt: NOW - MINUTE,
      retryAt: NOW + 9 * MINUTE,
      issue: {
        reason: "auth",
        severity: "error",
        title: "Signed out",
        message: "This account behind CLIProxyAPI needs a fresh sign-in in the router's panel.",
        action: "review_setup",
        actionLabel: "Open Accounts",
        detail: "HTTP 401",
        attention: true,
      },
    },
  },
  uses: [["chat", PLAN]],
};

const ROUTER_DERIVED_SETTLED_ZERO: Account = {
  id: "cliproxy:a4",
  provider: "cliproxy",
  profileType: "api_key",
  usageDisplayName: "CLIProxyAPI",
  usagePlan: "Claude Code",
  routerAccount: { prefix: "a4", ref: "a1b2c3d4e5f60718", type: "claude", label: "claude-idle", plan: "pro", from: "cliproxy:default" },
  windows: [
    { label: "5h", usedPercent: 0 },
    { label: "Week", usedPercent: 0 },
  ],
  usageExtra: { routerAccountStatus: "active" },
  uses: [["chat", PLAN]],
};

const ROUTER_DERIVED_PENDING: Account = {
  id: "cliproxy:a3",
  provider: "cliproxy",
  profileType: "api_key",
  usageDisplayName: "CLIProxyAPI",
  routerAccount: { prefix: "a3", ref: "4db1e2068d8a231b", type: "claude", label: "claude-pending", from: "cliproxy:default" },
  uses: [["chat", PLAN]],
};

/** D-1201: a CLIProxyAPI router with derived accounts (`cliproxy:<prefix>`). Each visible derived account keeps its
 *  own header tile ("via CLIProxyAPI"); the router's accounts no profile claims (claude-4, xai-1) get tiles keyed on
 *  their refs, beside direct accounts with no merging. */
const ROUTER_DERIVED_D2: Account = {
  id: "cliproxy:b2",
  provider: "cliproxy",
  profileType: "api_key",
  usageDisplayName: "CLIProxyAPI",
  usagePlan: "Claude Code",
  routerAccount: { prefix: "b2", ref: "8640a1b2c3d4e5f6", type: "claude", label: "b2", plan: "pro", from: "cliproxy:default" },
  windows: [
    { label: "5h", usedPercent: 18, resetAt: NOW + 2 * HOUR + 15 * MINUTE },
    { label: "Week", usedPercent: 42, resetAt: NOW + 5 * DAY },
  ],
  usageExtra: { routerAccountStatus: "active" },
  uses: [["chat", PLAN], ["image-description", PLAN]],
};

const ROUTER_DERIVED_D3_BLOCKED: Account = {
  id: "cliproxy:b3",
  provider: "cliproxy",
  profileType: "api_key",
  usageDisplayName: "CLIProxyAPI",
  usagePlan: "Claude Code",
  routerAccount: { prefix: "b3", ref: "b71e04c9a3f25d18", type: "claude", label: "b3", plan: "pro", from: "cliproxy:default" },
  windows: [
    { label: "5h", usedPercent: 3, resetAt: NOW + 2 * HOUR },
    { label: "Week", usedPercent: 100, resetAt: NOW + 2 * DAY + 5 * HOUR, blocked: true, retryAt: NOW + 2 * DAY + 5 * HOUR },
  ],
  usageExtra: { routerAccountStatus: "blocked" },
  uses: [["chat", PLAN]],
};

const ROUTER_DERIVED_D4_COOLING: Account = {
  id: "cliproxy:b4",
  provider: "cliproxy",
  profileType: "api_key",
  usageDisplayName: "CLIProxyAPI",
  usagePlan: "Claude Code",
  routerAccount: { prefix: "b4", ref: "0d4c8e7a96b1f230", type: "claude", label: "b4", plan: "pro", from: "cliproxy:default" },
  windows: [],
  usageExtra: { routerAccountStatus: "cooling", resting: { until: NOW + 25 * MINUTE, reason: "rate_limit" } },
  uses: [["chat", PLAN]],
};

const ROUTER_DERIVED_CODEX: Account = {
  id: "cliproxy:x1",
  provider: "cliproxy",
  profileType: "api_key",
  usageDisplayName: "CLIProxyAPI",
  usagePlan: "Codex",
  routerAccount: { prefix: "x1", ref: "e5a2973c1b0f4d86", type: "codex", label: "codex-1", plan: "plus", from: "cliproxy:default" },
  windows: [],
  usageExtra: { routerAccountStatus: "active" },
  uses: [["chat", PLAN]],
};

const ROUTER_DERIVED_ANTIGRAVITY: Account = {
  id: "cliproxy:a1",
  provider: "cliproxy",
  profileType: "api_key",
  usageDisplayName: "CLIProxyAPI",
  usagePlan: "Antigravity",
  routerAccount: { prefix: "a1", ref: "3f9a1c07b2d84e65", type: "antigravity", label: "ag-main", from: "cliproxy:default" },
  windows: [
    { label: "Antigravity", usedPercent: 100, blocked: true, retryAt: NOW + 3 * DAY + 7 * HOUR, resetAt: NOW + 3 * DAY + 7 * HOUR },
  ],
  usageExtra: { routerAccountStatus: "blocked" },
  uses: [["chat", PLAN]],
};

const ROUTER_DERIVED_DISABLED: Account = {
  id: "cliproxy:off",
  provider: "cliproxy",
  profileType: "api_key",
  usageDisplayName: "CLIProxyAPI",
  routerAccount: { prefix: "off", type: "claude", label: "Hidden", disabledInRouter: true, from: "cliproxy:default" },
};

const SETS: Record<string, Account[]> = {
  one: [WORK],
  two: [WORK, CHATGPT],
  full: [WORK, PERSONAL, SIDE, LAB, CHATGPT, XAI],
  // The paused account the only one with a warning, ordered after the active ones: the strip used to open scrolled to it.
  late: [WORK, PERSONAL, SIDE, CHATGPT, XAI],
  "player-one": [PLAYER_ONE_ACTIVE, PERSONAL],
  "player-one-two-keys": [PLAYER_ONE_ACTIVE, PLAYER_ONE_SECOND_KEY, ROUTER_ACTIVE, ROUTER_DERIVED_D2, PERSONAL],
  "player-one-blocked": [PLAYER_ONE_BLOCKED, PERSONAL],
  "player-one-no-plan": [PLAYER_ONE_NO_PLAN, PERSONAL],
  router: [ROUTER_ACTIVE, ROUTER_DERIVED_D2, ROUTER_DERIVED_D3_BLOCKED, ROUTER_DERIVED_D4_COOLING, ROUTER_DERIVED_CODEX, ROUTER_DERIVED_ANTIGRAVITY, PERSONAL],
  "router-five-claude": [ROUTER_ACTIVE, ROUTER_DERIVED_D2, ROUTER_DERIVED_D3_BLOCKED, ROUTER_DERIVED_D4_COOLING, ROUTER_DERIVED_SETTLED_ZERO, ROUTER_DERIVED_SIGNED_OUT_STALE, PERSONAL],
  "router-derived": [
    ROUTER_ACTIVE,
    ROUTER_DERIVED_D2,
    ROUTER_DERIVED_D3_BLOCKED,
    ROUTER_DERIVED_D4_COOLING,
    ROUTER_DERIVED_CODEX,
    ROUTER_DERIVED_ANTIGRAVITY,
    ROUTER_DERIVED_DISABLED,
    PERSONAL,
    CHATGPT,
  ],
  "router-placeholder": [ROUTER_ACTIVE, ROUTER_DERIVED_PENDING, PERSONAL],
  "router-settled": [ROUTER_ACTIVE, ROUTER_DERIVED_SETTLED_ZERO, ROUTER_DERIVED_D2, ROUTER_DERIVED_D4_COOLING, ROUTER_DERIVED_SIGNED_OUT_STALE, PERSONAL],
  "router-stale-states": [ROUTER_ACTIVE, ROUTER_DERIVED_D2, ROUTER_DERIVED_SIGNED_OUT_STALE, ROUTER_DERIVED_D4_COOLING, PERSONAL],
  "router-week-spent": [ROUTER_ACTIVE, ROUTER_DERIVED_D3_BLOCKED, ROUTER_DERIVED_D2, ROUTER_DERIVED_D4_COOLING, PERSONAL],
  "router-key-rejected": [ROUTER_KEY_REJECTED, PERSONAL],
  "antigravity-sign-ins": [PERSONAL],
};
const ACCOUNTS = SETS[SET] ?? SETS.full!;

const ANTIGRAVITY_SIGN_INS =
  SET === "antigravity-sign-ins"
    ? [
        {
          provider: "antigravity",
          displayName: "Google · work-linux",
          profileId: "google-antigravity:node-linux",
          plan: "Google AI Ultra",
          observedAt: NOW - 2 * MINUTE,
          lastSuccessAt: NOW - 2 * MINUTE,
          nextRefreshAt: NOW + 3 * MINUTE,
          windows: [
            { label: "Gemini Models · 5h", usedPercent: 17, resetAt: NOW + 40 * MINUTE, accountWide: false },
            { label: "Gemini Models · Week", usedPercent: 45, resetAt: NOW + 5 * DAY + 8 * HOUR, accountWide: false },
            { label: "Claude and GPT models · 5h", usedPercent: 0, resetAt: NOW + 5 * HOUR, accountWide: false },
            { label: "Claude and GPT models · Week", usedPercent: 0, resetAt: NOW + 6 * DAY, accountWide: false },
          ],
          signIn: {
            harness: "antigravity",
            nodeId: "node-linux",
            computerName: "work-linux",
            agentIds: ["agy-pc"],
            projectIds: ["proj-1p"],
            email: "work@example.com",
            status: "signed-in",
            quotaStatus: "ok" as const,
          },
        },
        {
          provider: "antigravity",
          displayName: "Google · home-win",
          profileId: "google-antigravity:node-win",
          plan: "Google AI Ultra",
          observedAt: NOW - 4 * MINUTE,
          nextRefreshAt: NOW + 11 * MINUTE,
          windows: [],
          signIn: {
            harness: "antigravity",
            nodeId: "node-win",
            computerName: "home-win",
            agentIds: ["agy-local"],
            projectIds: ["proj-1p"],
            email: "personal@example.com",
            status: "signed-in",
            quotaStatus: "not_reported" as const,
            quotaReason: "unsupported_version",
          },
        },
      ]
    : [];

function usedFor(profileId: string) {
  const account = ACCOUNTS.find((entry) => entry.id === profileId);
  return {
    profileId,
    stepOpen: false,
    rows: (account?.uses ?? []).map(([kind, phrase]) => ({
      kind,
      place: "routable",
      routable: true,
      phrase,
      canBill: phrase !== PLAN,
      decidedBy: "nothing",
    })),
  };
}

function answer(method: string, request: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return {
        providers: ACCOUNTS.map(({ id, provider, profileType, customName, account, catalogueLinks, usageExtra, usageDisplayName, routerAccount }) => ({
          id,
          provider,
          source: "profile",
          type: profileType ?? "oauth",
          ...(customName ? { customName } : {}),
          ...(account ? { account } : {}),
          ...(catalogueLinks ? { catalogueLinks } : {}),
          ...(routerAccount ? { routerAccount } : {}),
          ...(usageExtra?.usageKind === "cpa-key-billing"
            ? { usageKind: "cpa-key-billing", usageLabel: usageDisplayName ?? provider }
            : usageExtra?.usageKind === "router-accounts"
              ? {
                  usageKind: "router-accounts",
                  usageLabel: usageDisplayName ?? provider,
                  routerKeyLinked: true,
                  routerUpstreams: ROUTER_UPSTREAMS,
                }
              : {}),
        })),
        accountOrder: {
          anthropic: ACCOUNTS.filter((a) => a.provider === "anthropic").map((a) => a.id),
          cliproxy: ACCOUNTS.filter((a) => a.provider === "cliproxy").map((a) => a.id),
        },
      };
    case "usage.status":
      return {
        updatedAt: NOW - 7 * MINUTE,
        providers: [
          ...ACCOUNTS.filter((entry) => entry.windows).map((entry) => ({
            provider: entry.provider,
            displayName: entry.usageDisplayName ?? (entry.provider === "anthropic" ? "Claude" : "ChatGPT"),
            ...(entry.usageExtra?.usageKind === "router-accounts" ? {} : { profileId: entry.id }),
            ...(entry.usagePlan ? { plan: entry.usagePlan } : {}),
            windows: entry.windows,
            // The last reading was seven minutes ago and the next try is in three, as the footer says.
            observedAt: NOW - 7 * MINUTE,
            lastSuccessAt: NOW - 7 * MINUTE,
            nextRefreshAt: NOW + 3 * MINUTE,
            stale: entry.provider !== "player-one-provider" && entry.provider !== "cliproxy",
            ...entry.usageExtra,
          })),
          ...ANTIGRAVITY_SIGN_INS,
        ],
      };
    case "cooldowns.list":
      return {
        cooldowns: ACCOUNTS.filter((entry) => entry.pausedFor).map((entry) => ({
          profileId: entry.id,
          provider: entry.provider,
          label: entry.id.split(":")[1],
          until: NOW + (entry.pausedFor ?? 0),
          reason: "weekly-limit",
        })),
      };
    case "cooldowns.clear":
      return { ok: true };
    case "providers.health":
      return { updatedAt: NOW, issues: [] };
    case "providers.usedFor":
      return usedFor(typeof request.profileId === "string" ? request.profileId : "");
    case "routing.get":
      return { table: { providerOrder: ["player-one-provider", "cliproxy", "anthropic", "openai-codex", "xai"] } };
    case "usage.clients":
      return { clients: [] };
    case "debug.session.tokenUsage":
      // Only the xAI sign-in has run anything today; Ollama is not set up here.
      return request.providerContains === "xai"
        ? {
            windows: [
              { hours: 1, totalTokens: 2_100, sessionCount: 1 },
              { hours: 24, totalTokens: 12_400, sessionCount: 3 },
              { hours: 168, totalTokens: 58_000, sessionCount: 9 },
            ],
          }
        : { windows: [] };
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
    <div className="page-backdrop min-h-screen bg-background text-foreground">
      {/* The status corner's place (12px in, 10px down): the round control the corner shows, the panel below it.
          Inline styles for the frame: dev-cards is outside tailwind's content globs. */}
      <div data-gallery-corner style={{ position: "fixed", top: 10, right: 12, display: "flex", gap: 8 }}>
        <ProviderStatusIndicator variant="corner" />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <TooltipProvider>
        <MemoryRouter initialEntries={["/"]}>
          <Page />
        </MemoryRouter>
      </TooltipProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);
