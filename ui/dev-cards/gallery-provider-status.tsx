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
  account: Record<string, unknown>;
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
  account: { provider: "player-one-provider", profileSource: "api_key", fetchedAt: NOW - 3 * MINUTE },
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

const PLAYER_ONE_BLOCKED: Account = {
  id: "player-one-provider:default",
  provider: "player-one-provider",
  profileType: "api_key",
  usageDisplayName: "Player One",
  usagePlan: "Starter",
  account: { provider: "player-one-provider", profileSource: "api_key", fetchedAt: NOW - 2 * MINUTE },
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
  account: { provider: "player-one-provider", profileSource: "api_key", fetchedAt: NOW - 2 * MINUTE },
  windows: [],
};

const SETS: Record<string, Account[]> = {
  one: [WORK],
  two: [WORK, CHATGPT],
  full: [WORK, PERSONAL, SIDE, LAB, CHATGPT, XAI],
  // The paused account the only one with a warning, ordered after the active ones: the strip used to open scrolled to it.
  late: [WORK, PERSONAL, SIDE, CHATGPT, XAI],
  "player-one": [PLAYER_ONE_ACTIVE, PERSONAL],
  "player-one-blocked": [PLAYER_ONE_BLOCKED, PERSONAL],
  "player-one-no-plan": [PLAYER_ONE_NO_PLAN, PERSONAL],
};
const ACCOUNTS = SETS[SET] ?? SETS.full!;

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
        providers: ACCOUNTS.map(({ id, provider, profileType, customName, account, catalogueLinks }) => ({
          id,
          provider,
          type: profileType ?? "oauth",
          ...(customName ? { customName } : {}),
          account,
          ...(catalogueLinks ? { catalogueLinks } : {}),
        })),
        accountOrder: { anthropic: ACCOUNTS.filter((a) => a.provider === "anthropic").map((a) => a.id) },
      };
    case "usage.status":
      return {
        updatedAt: NOW - 7 * MINUTE,
        providers: ACCOUNTS.filter((entry) => entry.windows).map((entry) => ({
          provider: entry.provider,
          displayName: entry.usageDisplayName ?? (entry.provider === "anthropic" ? "Claude" : "ChatGPT"),
          ...(entry.profileType === "api_key" ? {} : { profileId: entry.id }),
          ...(entry.usagePlan ? { plan: entry.usagePlan } : {}),
          windows: entry.windows,
          // The last reading was seven minutes ago and the next try is in three, as the footer says.
          observedAt: NOW - 7 * MINUTE,
          lastSuccessAt: NOW - 7 * MINUTE,
          nextRefreshAt: NOW + 3 * MINUTE,
          stale: entry.provider !== "player-one-provider",
        })),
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
      return { table: { providerOrder: ["player-one-provider", "anthropic", "openai-codex", "xai"] } };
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
