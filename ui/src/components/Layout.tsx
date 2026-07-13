import { Search, ArrowLeft, SlidersHorizontal, Pin, Check, X, Bot, Loader2, Cog, ChevronLeft, ChevronRight, Activity, ExternalLink, Plug, MessageCircleQuestion, MessageSquare, Snowflake, VolumeX, MoreVertical } from "lucide-react";
import { useMemo, useState, useEffect, useRef, useCallback, useContext, Suspense } from "react";
import { Outlet, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useAgentList, usePinnedSessions, renameSession, useSystemResources } from "@/monitors/hooks";
import { isStale } from "@/monitors/system-resources";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { formatAge, cleanTitle } from "@/components/session-helpers";
import { useJobHealthCheck, useJobsApi, useHeaderStats, useProviderUsage, useProviderAccounts, useProviderCooldowns, clearAccountCooldown, type HeaderStats, type SearchIndexerStatus, type ProviderUsageSummary, type ProviderUsageSnapshot, type ProviderAccount, type ProviderAccountsMap } from "@/gateway/jobsApi";
import type { ProviderAccountCooldown } from "@/gateway/providerUsage";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { toast } from "sonner";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { useSession } from "@/contexts/SessionContext";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { useOfflineReadingMode } from "@/contexts/OfflineReadingModeContext";
import { colorToHslTriplet } from "@/lib/brand-color";
import { setPendingChatPrompt } from "@/lib/pendingChatPrompt";
import { GatewayContext } from "@/gateway/store";
import OperatorInbox from "./OperatorInbox";
import { NotesButton } from "./notes/NotesButton";
import { NewStickerCorner, STICKER_CORNER_ENABLED } from "./notes/NewStickerCorner";
import { PluginBanner } from "./setup/PluginBanner";
import { PressureBanner } from "./system-resources/PressureBanner";
import { SystemResourcesChip } from "./system-resources/SystemResourcesChip";
import { SystemStatusSummary } from "./system-resources/SystemStatusSummary";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import Sidebar, { SidebarRestoreButton } from "./Sidebar";
import { SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";
import { EasyWordmark } from "./EasyWordmark";
import { ProviderDetailModal, providerStatusUrl } from "./ProviderDetailModal";
import { useIsMobile } from "@/hooks/use-mobile";
import { useMobilePreviewActive } from "@/lib/mobile-preview-store";
import { useKeyboardOpen } from "@/hooks/use-keyboard-open";
import BottomTabBar, { BOTTOM_TAB_BAR_HEIGHT_PX } from "./mobile/BottomTabBar";
import MobileMenuSheet from "./mobile/MobileMenuSheet";
import { AnthropicBurst, OpenAISwirl } from "./icons/ProviderIcons";
import { getHiddenHorizontalItemValues, getHorizontalScrollState } from "@/lib/horizontal-scroll";
import { HEADER_POPOVER_SIDE_OFFSET } from "@/lib/header-popover";
import {
  getProviderAlertMuteMode,
  isProviderAlertMuted,
  loadProviderAlertMutes,
  reconcileProviderAlertMutes,
  saveProviderAlertMutes,
  withProviderAlertMute,
  withProviderAlertMuteForever,
  withoutProviderAlertMute,
  type ProviderAlertMuteMode,
  type ProviderAlertMutes,
  type ProviderAlertStates,
} from "@/lib/provider-alert-mutes";

const pageInfo: Record<string, { title: string; subtitle?: string }> = {
  "/": { title: "Search Chats" },
  "/activity": { title: "Messages", subtitle: "Operator inbox and history" },
  "/usage": { title: "Usage" },
  "/search": { title: "Search" }, // overridden by dynamic scope title below
  "/workspaces": { title: "Workspaces", subtitle: "Manage workspaces and cloud storage" },
  "/cron": { title: "Scheduled Jobs", subtitle: "Scheduled tasks and automations" },
  "/jobs": { title: "Jobs", subtitle: "Search and manage jobs" },
  "/manage/flows": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/library": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/runs": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/providers": { title: "Flows", subtitle: "Flow management" },
  "/manage/alerts": { title: "Alerts", subtitle: "Reply channels and routing" },
  "/manage/contacts": { title: "Contacts", subtitle: "Lists, contacts, and how to reach them" },
  "/manage/webhooks": { title: "Webhooks", subtitle: "Inbound HTTP endpoints across one-shot, flow triggers, and consumers" },
  "/manage/messaging": { title: "Messaging", subtitle: "Connected platforms and accounts" },
  "/manage/observe": { title: "Observe", subtitle: "Trace viewer over captured LLM calls" },
  "/manage/system": { title: "System", subtitle: "CPU, memory, and gateway resource usage" },
  "/backups": { title: "Backups", subtitle: "Export and restore platform state" },
  "/debug/sessions": { title: "Conversations", subtitle: "Conversation inspector" },
  "/debug/logs": { title: "System Logs", subtitle: "Gateway and plugin logs" },
  "/voice": { title: "Voice", subtitle: "Voice bot test harness" },
};

function formatResetTime(resetAt: number): string {
  const now = Date.now();
  const diffMs = resetAt - now;
  if (diffMs <= 0) return "Now";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `Resets in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Resets in ${hours}h`;
  const days = Math.floor(hours / 24);
  return `Resets in ${days}d`;
}

/** Picks the highest usage % across all providers, preferring 5hr windows. */
function getMaxUsagePercent(providers: { windows: { label: string; usedPercent: number }[] }[]): number | null {
  let max5hr: number | null = null;
  let maxAny: number | null = null;
  for (const p of providers) {
    for (const w of p.windows) {
      const v = Math.round(Math.max(0, Math.min(100, w.usedPercent)));
      if (/5\s*h/i.test(w.label)) {
        if (max5hr === null || v > max5hr) max5hr = v;
      }
      if (maxAny === null || v > maxAny) maxAny = v;
    }
  }
  return max5hr ?? maxAny;
}

/** Friendly label for the usage-panel header. The gateway reports the ChatGPT
 *  subscription provider as "Codex"; show the brand names operators recognise. */
function providerPanelLabel(displayName: string): string {
  if (/codex|chatgpt/i.test(displayName)) return "ChatGPT Subscription";
  if (/claude|anthropic/i.test(displayName)) return "Claude Subscription";
  return displayName;
}

/** Safe readers for the provider-specific `account.details` bag. The anthropic
 *  and openai-codex shapes differ (different offer models), so callers pull only
 *  the keys they expect for that provider. See the onboard.status account spec. */
function detailString(account: ProviderAccount, key: string): string | undefined {
  const v = account.details?.[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function detailFlag(account: ProviderAccount, key: string): boolean {
  return account.details?.[key] === true;
}

/** Marketed ChatGPT plan tiers, mirroring the gateway's onboard-auth
 *  CODEX_PLAN_LABELS table so the UI shows the same names. */
const CHATGPT_PLAN_TIERS: Record<string, string> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};

/** Claude Max usage multiplier (5x / 20x), sniffed from any tier string the
 *  account carries -- mirrors the gateway's detectClaudeMaxTier. */
function claudeMaxMultiplier(account: ProviderAccount): string | undefined {
  const hay = [
    account.rateTier,
    detailString(account, "rateLimitTier"),
    detailString(account, "organizationType"),
    detailString(account, "seatTier"),
  ]
    .filter(Boolean)
    .join(" ");
  if (/20\s*x/i.test(hay)) return "20x";
  if (/5\s*x/i.test(hay)) return "5x";
  return undefined;
}

/** Short marketed plan tier for the badge -- "Max 20x", "Pro", "Plus", etc.
 *  Prefers the gateway's branded planLabel (dropping the leading provider word,
 *  since the panel title already names the provider), and otherwise derives the
 *  tier from the plan code plus rate tier. Returns undefined when no plan. */
function planTierLabel(account: ProviderAccount): string | undefined {
  if (account.planLabel) {
    const stripped = account.planLabel.replace(/^(claude|chatgpt)\s+/i, "").trim();
    return stripped || account.planLabel;
  }
  const plan = account.plan?.toLowerCase();
  if (/claude|anthropic/i.test(account.provider)) {
    if (plan === "max" || detailFlag(account, "hasClaudeMax")) {
      const mult = claudeMaxMultiplier(account);
      return mult ? `Max ${mult}` : "Max";
    }
    if (plan === "pro" || detailFlag(account, "hasClaudePro")) return "Pro";
    if (plan === "free") return "Free";
    return undefined;
  }
  // ChatGPT and any other plan-code-based provider.
  if (plan) return CHATGPT_PLAN_TIERS[plan] ?? plan.charAt(0).toUpperCase() + plan.slice(1);
  return undefined;
}

/** Subscription status + extra-usage line, surfaced from a Claude account's
 *  `details` (subscriptionStatus / hasExtraUsageEnabled). Renders nothing for
 *  providers that don't carry these fields (e.g. ChatGPT), so it self-gates. */
function AccountStatusLine({ account }: { account: ProviderAccount }) {
  const status = detailString(account, "subscriptionStatus");
  const extraUsage = detailFlag(account, "hasExtraUsageEnabled");
  if (!status && !extraUsage) return null;

  const active = status === "active";
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 mt-1 text-[10px] text-muted-foreground/70">
      {status && (
        <span className="inline-flex items-center gap-1">
          <span
            className={`w-1.5 h-1.5 rounded-full ${active ? "bg-[hsl(var(--status-done))]" : "bg-[hsl(var(--status-warn))]"}`}
          />
          {active ? "Active" : status.replace(/_/g, " ")}
        </span>
      )}
      {status && extraUsage && <span aria-hidden>·</span>}
      {extraUsage && <span>Extra usage on</span>}
    </div>
  );
}

/** Signed-in identity block for a subscription provider: email (or plan tier
 *  when the email is absent), the branded plan tier as a badge, org name, and
 *  the status line. The raw rate tier is intentionally not shown -- the plan
 *  tier ("Max 20x", "Pro", ...) conveys it in human terms. */
function AccountSummary({ account, onOpenDetails }: { account: ProviderAccount; onOpenDetails: () => void }) {
  const tier = planTierLabel(account);
  const verified = !!account.email && detailFlag(account, "emailVerified");
  // Never render a blank identity row: fall back to the plan tier when a
  // sign-in path returned no email.
  const primary = account.email ?? tier ?? account.planLabel;

  // The whole block opens the full-detail modal; the chevron signals it.
  return (
    <button
      type="button"
      onClick={onOpenDetails}
      title="View full account details"
      className="w-full text-left px-3 pb-2 border-b border-border hover:bg-accent/40 transition-colors group"
    >
      <div className="flex items-center gap-1.5">
        {/* ChatGPT exposes emailVerified via details; Claude doesn't. */}
        {verified && (
          <Check className="w-3 h-3 shrink-0 text-[hsl(var(--status-done))]" aria-label="Email verified" />
        )}
        <span className="text-xs font-medium text-foreground truncate" title={primary}>
          {primary}
        </span>
        {/* Branded plan tier -- a separate chip only when an email leads. */}
        {tier && account.email && (
          <span className="shrink-0 rounded-full bg-primary/10 text-primary text-[10px] font-semibold px-1.5 py-0.5 leading-none">
            {tier}
          </span>
        )}
        <ChevronRight className="w-3.5 h-3.5 ml-auto shrink-0 text-muted-foreground/40 group-hover:text-muted-foreground transition-colors" />
      </div>
      {account.orgName && (
        <div className="text-[10px] text-muted-foreground/70 mt-0.5 break-words">
          {account.orgName}
        </div>
      )}
      <AccountStatusLine account={account} />
    </button>
  );
}

function pickHeaderWindows(windows: { label: string; usedPercent: number }[]): number[] {
  const clamp = (w: { usedPercent: number }) => Math.round(Math.max(0, Math.min(100, w.usedPercent)));
  // Put the aggregate short and weekly meters first, then retain model-specific
  // meters. Current provider payloads can expose two or three useful buckets.
  const findIndex = (re: RegExp, excluded: Set<number>) => {
    const matches = windows
      .map((window, index) => ({ window, index }))
      .filter(({ window, index }) => !excluded.has(index) && re.test(window.label));
    if (matches.length === 0) return -1;
    matches.sort((a, b) => a.window.label.length - b.window.label.length);
    return matches[0].index;
  };

  const selected = new Set<number>();
  const h5 = findIndex(/5\s*h/i, selected);
  if (h5 >= 0) selected.add(h5);
  const weekly = findIndex(/week/i, selected);
  const daily = weekly >= 0 ? -1 : findIndex(/dai?l/i, selected);
  if (weekly >= 0) selected.add(weekly);
  else if (daily >= 0) selected.add(daily);
  for (let index = 0; index < windows.length && selected.size < 3; index += 1) {
    selected.add(index);
  }
  return Array.from(selected, (index) => clamp(windows[index]));
}

function usageBarColor(percent: number): string {
  if (percent >= 85) return "bg-destructive";
  if (percent >= 60) return "bg-[hsl(var(--status-warn))]";
  return "bg-blue-500";
}
// Header usage indicator -- shows instant local token counts, upgrades to
// provider rate-limit bars once usage.status resolves (lazy, with 10s timeout).

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(0)}k`;
  return String(tokens);
}

interface SessionTokenWindowBucket {
  totalTokens: number;
  sessionCount: number;
}

interface SessionTokenUsage {
  hour: SessionTokenWindowBucket;
  day: SessionTokenWindowBucket;
  week: SessionTokenWindowBucket;
}

// Token-usage chips (Ollama, Grok) reflect live activity, so they poll faster
// than the slow provider rate-limit chips (Claude / ChatGPT). useVisiblePolling
// still tears the interval down on hidden tabs, so this only fires while the tab
// is visible.
const TOKEN_USAGE_POLL_INTERVAL_MS = 30_000;

/**
 * Common hook: aggregate session-derived token usage for a provider from the
 * gateway's session list, across three rolling windows (1h / 24h / 7d) in one
 * pass. Used by any provider whose usage isn't surfaced through `usage.status`
 * rate-limit windows (Ollama, xAI/Grok) — these aren't capped the same way as
 * Anthropic/OpenAI, so we sum per-session token counts instead.
 *
 * `providerContains` is a case-insensitive substring matched against each
 * session's `modelProvider` server-side (e.g. "ollama", "xai"). The chip in
 * the topbar gets a single headline number (the 24h bucket — closest to
 * "today's usage") and the dropdown panel breaks it down across all three
 * windows to match the Claude / ChatGPT rate-limit panels.
 */
function useSessionTokenUsage(providerContains: string): SessionTokenUsage | null {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [data, setData] = useState<SessionTokenUsage | null>(null);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (status !== "connected") return;
    const id = ++fetchRef.current;
    void (async () => {
      // Server-side aggregate (debug.session.tokenUsage) returns just the
      // per-window token sums — a few numbers — instead of the old 500-session
      // pull (~100KB) we summed client-side on every poll.
      const res = await gw.request("debug.session.tokenUsage", {
        providerContains,
        windowsHours: [1, 24, 168],
      });
      if (id !== fetchRef.current || !res.ok) return;
      const windows = (res.payload as { windows?: Array<{ hours: number; totalTokens: number; sessionCount: number }> })?.windows ?? [];
      const bucket = (hours: number): SessionTokenWindowBucket => {
        const w = windows.find((x) => x.hours === hours);
        return { totalTokens: w?.totalTokens ?? 0, sessionCount: w?.sessionCount ?? 0 };
      };
      setData({ hour: bucket(1), day: bucket(24), week: bucket(168) });
    })();
  }, [gw, status, providerContains]);

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  useVisiblePolling(doFetch, status === "connected", TOKEN_USAGE_POLL_INTERVAL_MS);

  return data;
}

interface ClientUsageWindow {
  totalTokens: number;
  calls: number;
}

interface GatewayClientUsage {
  tag: string;
  activeNow: boolean;
  callsPerMin: number;
  hour: ClientUsageWindow;
  day: ClientUsageWindow;
}

// Poll fast while any client is actively calling the gateway (so the brain
// pulses and the counts climb live), slowly when idle. useVisiblePolling
// restarts its interval when the cadence changes and suspends on a hidden tab.
const CLIENT_USAGE_POLL_ACTIVE_MS = 4_000;
const CLIENT_USAGE_POLL_IDLE_MS = 30_000;

// Seeds a new chat from the gateway-clients dropdown's "Explain this to me"
// button. Points the agent at the skill so the explanation stays accurate as
// the feature evolves, rather than freezing an explanation in the UI.
const EXPLAIN_GATEWAY_CLIENTS_PROMPT =
  "Load the `easy-gateway-usage` skill and explain to me, in plain language, what the " +
  "Gateway clients section in the header Status panel is showing. Cover: what the OpenAI-compatible " +
  "completions gateway is and how external clients (like Fold's memory indexer) use it, how " +
  "per-client call/token usage is tracked, what Fold (memory) is spending tokens on, and how " +
  "this relates to the provider tabs in the same panel. Link to the relevant settings/provider pages where useful.";

/** Friendly header + optional description for a gateway client tag. Fold (the
 *  memory indexer) gets a bespoke label + blurb; other callers (claw CLI, voice
 *  bot, ad-hoc API clients) fall back to their capitalised tag. */
function describeGatewayClient(tag: string): { label: string; description?: string } {
  if (tag === "fold") {
    return {
      label: "Fold (memory)",
      description:
        "Fold (memory) uses your LLM to understand the relationships between your memory items. That work consumes tokens.",
    };
  }
  // Other callers are keyed by their raw User-Agent; show it as-is.
  return { label: tag === "unknown" ? "Unidentified client" : tag };
}

/**
 * Per-client activity on the gateway's OpenAI-compatible HTTP endpoint, from its
 * in-memory counters (`usage.clients`). Each external caller (Fold's memory
 * indexer, the claw CLI, the voice bot, ...) tags its LLM calls, so this returns
 * one entry per client with rolling 1h / 24h call+token windows and a live
 * "active now" flag. Sorted Fold-first, then by 24h tokens.
 */
function useGatewayClients(): GatewayClientUsage[] | null {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [data, setData] = useState<GatewayClientUsage[] | null>(null);
  const fetchRef = useRef(0);

  const doFetch = useCallback(() => {
    if (status !== "connected") return;
    const id = ++fetchRef.current;
    void (async () => {
      const res = await gw.request("usage.clients", {});
      if (id !== fetchRef.current || !res.ok) return;
      const raw =
        (res.payload as {
          clients?: Array<{
            tag?: string;
            activeNow?: boolean;
            callsPerMin?: number;
            hour?: { totalTokens?: number; calls?: number };
            day?: { totalTokens?: number; calls?: number };
          }>;
        })?.clients ?? [];
      const clients: GatewayClientUsage[] = raw
        .filter((c): c is typeof c & { tag: string } => typeof c.tag === "string" && !!c.tag)
        .map((c) => ({
          tag: c.tag,
          activeNow: !!c.activeNow,
          callsPerMin: c.callsPerMin ?? 0,
          hour: { totalTokens: c.hour?.totalTokens ?? 0, calls: c.hour?.calls ?? 0 },
          day: { totalTokens: c.day?.totalTokens ?? 0, calls: c.day?.calls ?? 0 },
        }))
        .sort((a, b) => {
          if ((a.tag === "fold") !== (b.tag === "fold")) return a.tag === "fold" ? -1 : 1;
          return b.day.totalTokens - a.day.totalTokens;
        });
      setData(clients);
    })();
  }, [gw, status]);

  useEffect(() => {
    doFetch();
  }, [doFetch]);

  const anyActive = !!data?.some((c) => c.activeNow);
  const interval = anyActive ? CLIENT_USAGE_POLL_ACTIVE_MS : CLIENT_USAGE_POLL_IDLE_MS;
  useVisiblePolling(doFetch, status === "connected", interval);

  return data;
}

/** Dropdown body listing each gateway client's recent activity. Mirrors the
 *  token-window layout of the provider chips so the panel reads consistently;
 *  Fold gets a bespoke header + description, other clients show their tag. */
function GatewayClientsPanel({ clients }: { clients: GatewayClientUsage[] }) {
  if (clients.length === 0) {
    return (
      <div className="px-3 py-3">
        <p className="text-xs text-muted-foreground">
          No clients have called the gateway's LLM endpoint yet. Activity from Fold (memory) and
          other API clients will appear here.
        </p>
      </div>
    );
  }
  return (
    <div className="divide-y divide-border">
      {clients.map((client) => {
        const { label, description } = describeGatewayClient(client.tag);
        return (
          <div key={client.tag} className="px-3 py-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-foreground">{label}</span>
              <span
                className={`text-[10px] tabular-nums font-medium ${client.activeNow ? "text-[hsl(var(--brand-icon))]" : "text-muted-foreground"}`}
              >
                {client.activeNow ? `active · ${client.callsPerMin}/min` : "idle"}
              </span>
            </div>
            {(
              [
                { label: "Last hour", bucket: client.hour },
                { label: "Last 24 hours", bucket: client.day },
              ] as const
            ).map(({ label: winLabel, bucket }) => (
              <div key={winLabel} className="flex flex-col gap-0.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">{winLabel}</span>
                  <span className="text-xs tabular-nums font-semibold text-foreground">
                    {bucket.totalTokens > 0 ? formatTokenCount(bucket.totalTokens) : "—"}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                  <span>tokens</span>
                  <span className="tabular-nums">
                    {bucket.calls} call{bucket.calls === 1 ? "" : "s"}
                  </span>
                </div>
              </div>
            ))}
            {description && <p className="text-[10px] text-muted-foreground/70">{description}</p>}
          </div>
        );
      })}
    </div>
  );
}

/** Map a header dropdown name to the gateway provider id its account lives
 *  under. Uses the same name matchers as the baseline merge above, so it works
 *  whether the live label is "Claude"/"Anthropic" or "ChatGPT"/"Codex". */
function accountForDropdown(
  name: string,
  accounts: Record<string, ProviderAccount> | null,
): ProviderAccount | null {
  if (!accounts) return null;
  if (/claude|anthrop/i.test(name)) return accounts["anthropic"] ?? null;
  if (/chatgpt|openai|codex|gpt/i.test(name)) return accounts["openai-codex"] ?? null;
  return null;
}

/** Provider ids (gateway provider strings) that back each header meter chip. */
const CHIP_PROVIDER_IDS: Record<string, string[]> = {
  Claude: ["anthropic"],
  ChatGPT: ["openai-codex", "openai"],
};

/** The active cooldown for a chip. Cooldown is per-ACCOUNT now (keyed by
 *  profileId in `cooldowns.list`), so a chip greys only when its own account is
 *  cooled; a placeholder chip with no profileId never greys. When every account
 *  of a provider is cooled, each of its chips greys individually. */
export function cooldownForChip(
  cooldowns: Record<string, ProviderAccountCooldown>,
  profileId?: string,
): ProviderAccountCooldown | null {
  return profileId ? (cooldowns[profileId] ?? null) : null;
}

/** Compact, live-counting "time remaining" for the cooldown banner. Shows
 *  seconds while under an hour so it visibly ticks down, coarser above. */
export function formatRemaining(ms: number): string {
  if (ms <= 0) return "any moment";
  const total = Math.floor(ms / 1000);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600) % 24;
  const d = Math.floor(total / 86400);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

export type HeaderChip = {
  key: string;
  /** Provider-family name -- drives the glyph, status link and cooldown lookup. */
  family: "Claude" | "ChatGPT" | "Ollama" | "Grok";
  profileId?: string;
  provider: ProviderUsageSnapshot | null;
  percents: number[];
  max: number;
  tokenUsage: SessionTokenUsage | null;
  account: ProviderAccount | null;
};

/**
 * Build the header usage chips: one per connected account for the OAuth
 * subscription families (Claude / ChatGPT) -- the gateway emits one usage
 * snapshot per account, each carrying a `profileId`. Each becomes a chip; the
 * chips are deliberately unlabelled (the account is shown in the dropdown), so
 * multiple accounts of one provider read as a tight cluster of usage numbers.
 * A family with no snapshot contributes no chip. Ollama / Grok aren't rate-limit
 * providers (no snapshot), so they stay a single token-aggregate chip each with
 * no account concept.
 *
 * Pure (no hooks) so the per-account fan-out can be unit-tested directly.
 */
export function buildHeaderChips(args: {
  providers: ProviderUsageSnapshot[];
  accounts: ProviderAccountsMap | null;
  ollamaTokens: SessionTokenUsage | null;
  grokTokens: SessionTokenUsage | null;
}): HeaderChip[] {
  const { providers, accounts, ollamaTokens, grokTokens } = args;

  // A family contributes a chip ONLY for the accounts whose usage snapshot has
  // arrived -- no zero-state placeholder. The chip zooms in when it appears.
  const familyChips = (family: "Claude" | "ChatGPT"): HeaderChip[] => {
    const ids = CHIP_PROVIDER_IDS[family] ?? [];
    const snaps = providers.filter((p) => ids.includes(p.provider));
    return snaps.map((snap) => {
      const account = snap.profileId
        ? (accounts?.byProfile[snap.profileId] ?? null)
        : accountForDropdown(family, accounts?.byProvider ?? null);
      const percents = snap.windows.length > 0 ? pickHeaderWindows(snap.windows) : [0, 0];
      return {
        key: snap.profileId ?? `${family}:${snap.provider}`,
        family,
        profileId: snap.profileId,
        provider: snap,
        percents,
        max: percents.length > 0 ? Math.max(...percents) : 0,
        tokenUsage: null,
        account,
      };
    });
  };

  // Ollama / Grok have no rate-limit windows like Claude/ChatGPT. They show as a
  // standing indicator (24h token count, or "·" when idle) -- NOT gated on recent
  // activity -- but ONLY where the provider is actually configured on this
  // instance. "Configured" is matched by the same substring the chip's token
  // aggregate uses (so `cloud-ollama` counts for Ollama, `xai` for Grok), against
  // the configured provider ids from onboard.status. Otherwise the chip would
  // wrongly appear on instances that never set the provider up.
  const tokenChip = (
    family: "Ollama" | "Grok",
    providerMatch: string,
    tokenUsage: SessionTokenUsage | null,
  ): HeaderChip[] => {
    const configured = (accounts?.providerIds ?? []).some((id) =>
      id.toLowerCase().includes(providerMatch),
    );
    return configured
      ? [{ key: family, family, provider: null, percents: [0, 0], max: 0, tokenUsage, account: null }]
      : [];
  };

  return [
    ...familyChips("Claude"),
    ...familyChips("ChatGPT"),
    ...tokenChip("Ollama", "ollama", ollamaTokens),
    ...tokenChip("Grok", "xai", grokTokens),
  ];
}

export type HeaderStatusTab = {
  value: string;
  label: string;
  title: string;
  chip: HeaderChip | null;
};

/** System is always first. Repeated provider families keep one tab per account,
 * with a short numeric suffix so no account disappears into an aggregate. */
export function buildHeaderStatusTabs(chips: HeaderChip[]): HeaderStatusTab[] {
  const totals = new Map<HeaderChip["family"], number>();
  for (const chip of chips) totals.set(chip.family, (totals.get(chip.family) ?? 0) + 1);

  const seen = new Map<HeaderChip["family"], number>();
  const providerTabs = chips.map((chip): HeaderStatusTab => {
    const index = (seen.get(chip.family) ?? 0) + 1;
    seen.set(chip.family, index);
    const label = (totals.get(chip.family) ?? 0) > 1 ? `${chip.family} ${index}` : chip.family;
    const identity = chip.account?.email ?? chip.account?.planLabel;
    return {
      value: `provider:${chip.key}`,
      label,
      title: identity ? `${chip.family}: ${identity}` : chip.family,
      chip,
    };
  });

  return [{ value: "system", label: "System", title: "System", chip: null }, ...providerTabs];
}

/** The compact value shown beside the original provider glyph in a status tab. */
export function formatHeaderChipValue(chip: HeaderChip): string {
  if (chip.provider?.error?.trim() === "Signed out") return "–";
  if (chip.tokenUsage) {
    return chip.tokenUsage.day.totalTokens > 0
      ? formatTokenCount(chip.tokenUsage.day.totalTokens)
      : "·";
  }
  if (chip.provider) return chip.percents.join("/");
  return "·";
}

function ProviderStatusGlyph({ family }: { family: HeaderChip["family"] }) {
  if (family === "Claude") {
    return <AnthropicBurst className="h-3.5 w-3.5 shrink-0 text-[#D97757]" />;
  }
  if (family === "ChatGPT") {
    return <OpenAISwirl className="h-3.5 w-3.5 shrink-0" />;
  }
  if (family === "Ollama") {
    return (
      <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-white ring-1 ring-border/70">
        <img src="/ollama-logo.png" alt="" aria-hidden className="h-3 w-3 object-contain" />
      </span>
    );
  }
  return (
    <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-neutral-950">
      <img src="/grok-logo.png" alt="" aria-hidden className="h-3.5 w-3.5 object-contain" />
    </span>
  );
}

function ProviderStatusTabLabel({
  tab,
  align = "center",
}: {
  tab: HeaderStatusTab;
  align?: "center" | "start";
}) {
  if (!tab.chip) return <span>{tab.label}</span>;
  return (
    <span
      className={`flex min-w-0 flex-col gap-1 leading-none ${
        align === "start" ? "items-start" : "items-center"
      }`}
    >
      <span className="max-w-24 truncate text-[10px] font-semibold">{tab.label}</span>
      <span className="inline-flex items-center gap-1.5 text-[11px] font-bold tabular-nums tracking-tight">
        <ProviderStatusGlyph family={tab.chip.family} />
        <span>{formatHeaderChipValue(tab.chip)}</span>
      </span>
    </span>
  );
}

/** A stable alert signature. Usage percentage ticks stay in the same red state;
 * recovery, a new error, or a new cooldown produces a different state. */
export function headerChipAlertStateKey(
  chip: HeaderChip,
  cooled: ProviderAccountCooldown | null,
): string | null {
  const states: string[] = [];
  const error = chip.provider?.error?.trim();
  if (error) states.push(`error:${error}`);
  if (cooled) states.push(`cooldown:${cooled.reason}:${cooled.until}`);
  if (chip.max >= 85) states.push("usage:red");
  return states.length > 0 ? states.join("|") : null;
}

/** A provider alert is an error, active account cooldown, or usage at 85%+. */
export function headerChipHasAlert(
  chip: HeaderChip,
  cooled: ProviderAccountCooldown | null,
): boolean {
  return headerChipAlertStateKey(chip, cooled) !== null;
}

function TokenUsagePanel({ name, tokenUsage }: { name: string; tokenUsage: SessionTokenUsage | null }) {
  if (!tokenUsage || tokenUsage.week.totalTokens === 0) {
    return (
      <div className="px-3 py-3">
        <p className="text-xs text-muted-foreground">
          No usage tracked yet. Once {name} runs a request through the gateway, usage will appear here.
        </p>
      </div>
    );
  }

  return (
    <div className="px-3 py-3 space-y-2.5">
      {(
        [
          { label: "Last hour", bucket: tokenUsage.hour },
          { label: "Last 24 hours", bucket: tokenUsage.day },
          { label: "Last 7 days", bucket: tokenUsage.week },
        ] as const
      ).map(({ label, bucket }) => (
        <div key={label} className="flex flex-col gap-0.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">{label}</span>
            <span className="text-xs tabular-nums font-semibold text-foreground">
              {bucket.totalTokens > 0 ? formatTokenCount(bucket.totalTokens) : "—"}
            </span>
          </div>
          <div className="flex items-center justify-between text-[10px] text-muted-foreground">
            <span>tokens</span>
            <span className="tabular-nums">
              {bucket.sessionCount} session{bucket.sessionCount === 1 ? "" : "s"}
            </span>
          </div>
        </div>
      ))}
      <p className="text-[10px] text-muted-foreground/70 pt-1 border-t border-border">
        Aggregated from the local session index. {name} does not expose rate-limit windows like Claude or ChatGPT.
      </p>
    </div>
  );
}

function providerStatusId(chip: HeaderChip): string | undefined {
  return (
    chip.provider?.provider ??
    chip.account?.provider ??
    (chip.family === "Claude"
      ? "anthropic"
      : chip.family === "ChatGPT"
        ? "openai-codex"
        : chip.family === "Grok"
          ? "xai"
          : undefined)
  );
}

function ProviderStatusTab({
  chip,
  cooled,
  alertStateKey,
  alertMuteMode,
  nowTick,
  onClose,
  onOpenDetails,
  onMuteUntilChange,
  onMuteForever,
  onUnmuteAlert,
}: {
  chip: HeaderChip;
  cooled: ProviderAccountCooldown | null;
  alertStateKey: string | null;
  alertMuteMode: ProviderAlertMuteMode;
  nowTick: number;
  onClose: () => void;
  onOpenDetails: () => void;
  onMuteUntilChange: () => void;
  onMuteForever: () => void;
  onUnmuteAlert: () => void;
}) {
  const gw = useGateway();
  const providerError = chip.provider?.error?.trim() || null;
  const signedOut = providerError === "Signed out";
  const alertMuted = alertMuteMode !== "none";
  const showAlertNotice = Boolean(providerError || cooled || alertStateKey);
  const showMuteCard = Boolean(alertStateKey || alertMuteMode === "forever");
  const statusId = providerStatusId(chip);
  const statusUrl = statusId ? providerStatusUrl(statusId) : undefined;

  return (
    <div>
      <div className="px-3 pt-3 pb-1.5 text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold">
        {providerPanelLabel(chip.provider?.displayName ?? chip.family)}
      </div>

      {chip.account && (chip.account.email || chip.account.planLabel) && (
        <AccountSummary account={chip.account} onOpenDetails={onOpenDetails} />
      )}

      {(showAlertNotice || showMuteCard) && (
        <div
          className={`mx-3 mb-2 mt-2 grid items-stretch gap-2 ${
            showAlertNotice && showMuteCard ? "grid-cols-2" : "grid-cols-1"
          }`}
        >
          {providerError ? (
            <div className="h-full rounded-md border border-[hsl(var(--destructive)/0.3)] bg-[hsl(var(--destructive)/0.1)] px-2.5 py-2 text-[11px] leading-snug text-[hsl(var(--destructive))]">
              <div className="flex items-start gap-2.5">
                <X className="h-8 w-8 shrink-0 opacity-90" />
                <div className="min-w-0">
                  {signedOut ? (
                    <>
                      <div>Signed out: this account's sign-in has expired.</div>
                      <div>Reconnect it under Settings → Providers to use it again.</div>
                    </>
                  ) : (
                    <>
                      <div className="font-medium">Provider error</div>
                      <div className="break-words">{providerError}</div>
                    </>
                  )}
                </div>
              </div>
            </div>
          ) : cooled ? (
            <div className="h-full rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11px] leading-snug text-red-600 dark:text-red-400">
              <div className="flex items-start gap-2.5">
                <Snowflake className="h-8 w-8 shrink-0 opacity-90" />
                <div className="min-w-0">
                  <div>Paused, over its usage limit.</div>
                  <div>
                    Back in{" "}
                    <span className="font-semibold tabular-nums">
                      {formatRemaining(cooled.until - nowTick)}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await clearAccountCooldown(gw, cooled.profileId);
                        toast.success(`${chip.family} cooldown cleared`);
                      } catch (error) {
                        toast.error(
                          `Couldn't clear ${chip.family} cooldown: ${error instanceof Error ? error.message : String(error)}`,
                        );
                      }
                    }}
                    className="mt-1.5 inline-flex items-center rounded-md border border-red-500/40 px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-red-500/15"
                  >
                    Clear cooldown
                  </button>
                </div>
              </div>
            </div>
          ) : alertStateKey ? (
            <div className="h-full rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11px] leading-snug text-red-600 dark:text-red-400">
              <div className="flex items-start gap-2.5">
                <Activity className="h-8 w-8 shrink-0 opacity-90" />
                <div className="min-w-0">
                  <div className="font-medium">Usage alert</div>
                  <div>Provider usage is at 85% or above.</div>
                </div>
              </div>
            </div>
          ) : null}

          {showMuteCard && (
            <div
              className={`flex h-full flex-col justify-between gap-3 rounded-md border px-2.5 py-2 text-[11px] ${
                alertMuted
                  ? "border-border bg-muted/60 text-muted-foreground"
                  : "border-destructive/25 bg-destructive/5 text-foreground"
              }`}
              aria-live="polite"
            >
              <span className="flex min-w-0 items-start gap-2">
                <VolumeX className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  {alertMuteMode === "forever"
                    ? "Provider alerts muted until you unmute them."
                    : alertMuteMode === "state"
                      ? "Alert muted until this provider changes state."
                      : "Choose how long to mute this provider alert."}
                </span>
              </span>
              {alertMuted ? (
                <button
                  type="button"
                  onClick={onUnmuteAlert}
                  className="inline-flex h-8 w-fit shrink-0 items-center rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
                >
                  Unmute alerts
                </button>
              ) : (
                <span className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={onMuteUntilChange}
                    className="inline-flex h-8 items-center rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
                  >
                    Mute until change
                  </button>
                  <button
                    type="button"
                    onClick={onMuteForever}
                    className="inline-flex h-8 items-center rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
                  >
                    Mute forever
                  </button>
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {chip.provider ? (
        <ProviderUsagePanel provider={chip.provider} />
      ) : (
        <TokenUsagePanel name={chip.family} tokenUsage={chip.tokenUsage} />
      )}

      {statusUrl && (
        <a
          href={statusUrl}
          target="_blank"
          rel="noreferrer noopener"
          onClick={onClose}
          className="flex items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title="Service status"
        >
          <span className="flex items-center gap-1.5">
            <Activity className="h-3.5 w-3.5" />
            Service status
          </span>
          <ExternalLink className="h-3 w-3" />
        </a>
      )}
    </div>
  );
}

function HeaderSystemTab({
  stats,
  clients,
  onClose,
}: {
  stats: HeaderStats;
  clients: GatewayClientUsage[];
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const { resetChat } = useSession();
  const { data } = useSystemResources();
  const snapshot = data?.snapshot ?? null;
  const stale =
    !!data &&
    !!snapshot &&
    (data.stale || isStale(data.lastReceivedAtMs, snapshot.sampleIntervalMs, Date.now()));
  const clientsActive = clients.filter((client) => client.activeNow).length;

  return (
    <div>
      <SystemStatusSummary
        snapshot={data?.available ? snapshot : null}
        stale={stale}
        agentsRunning={data?.agentsRunning ?? 0}
        activeJobs={stats.runsActive}
        scheduledTasks={stats.scheduledTasksEnabled}
      />

      <div className="border-t border-border">
        <div className="flex items-center justify-between gap-2 px-3 pt-3 pb-1.5">
          <span className="inline-flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold">
            <Plug className="h-3 w-3" />
            Gateway clients
          </span>
          <span className="text-[10px] text-muted-foreground">
            {clientsActive > 0 ? `${clientsActive} active` : "Idle"}
          </span>
        </div>
        <GatewayClientsPanel clients={clients} />
      </div>

      <button
        type="button"
        onClick={() => {
          onClose();
          navigate("/search?scope=sessions&agent=passthrough");
        }}
        className="flex w-full items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        title="View the passthrough conversations"
      >
        <span className="flex items-center gap-1.5">
          <MessageSquare className="h-3.5 w-3.5" />
          View conversations
        </span>
        <ChevronRight className="h-3 w-3" />
      </button>

      <button
        type="button"
        onClick={() => {
          onClose();
          setPendingChatPrompt(EXPLAIN_GATEWAY_CLIENTS_PROMPT);
          resetChat();
          if (location.pathname !== "/" || location.search) navigate("/");
        }}
        className="flex w-full items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        title="Open a chat that explains this"
      >
        <span className="flex items-center gap-1.5">
          <MessageCircleQuestion className="h-3.5 w-3.5" />
          Explain this to me
        </span>
        <ChevronRight className="h-3 w-3" />
      </button>

    </div>
  );
}

function HeaderStatusIndicator({ stats }: { stats: HeaderStats }) {
  const navigate = useNavigate();
  const { data: providerData } = useProviderUsage();
  const { data: accounts } = useProviderAccounts();
  const cooldowns = useProviderCooldowns();
  const ollamaTokens = useSessionTokenUsage("ollama");
  const grokTokens = useSessionTokenUsage("xai");
  const clients = useGatewayClients() ?? [];
  const [open, setOpen] = useState(false);
  const [selectedTab, setSelectedTab] = useState("system");
  const [detailsChipKey, setDetailsChipKey] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [alertMutes, setAlertMutes] = useState<ProviderAlertMutes>(loadProviderAlertMutes);
  const tabsListRef = useRef<HTMLDivElement>(null);
  const [tabScroll, setTabScroll] = useState({ canScrollLeft: false, canScrollRight: false });
  const [hiddenTabValues, setHiddenTabValues] = useState<string[]>([]);

  const chips = useMemo(
    () =>
      buildHeaderChips({
        providers: providerData?.providers ?? [],
        accounts: accounts ?? null,
        ollamaTokens,
        grokTokens,
      }),
    [accounts, grokTokens, ollamaTokens, providerData?.providers],
  );
  const tabs = useMemo(() => buildHeaderStatusTabs(chips), [chips]);
  const activeTab = tabs.some((tab) => tab.value === selectedTab) ? selectedTab : "system";
  const alertStates = useMemo<ProviderAlertStates>(
    () =>
      Object.fromEntries(
        chips.map((chip) => [
          chip.key,
          headerChipAlertStateKey(chip, cooldownForChip(cooldowns, chip.profileId)),
        ]),
      ),
    [chips, cooldowns],
  );
  const { alertCount, mutedAlertCount } = useMemo(() => {
    let active = 0;
    let muted = 0;
    for (const chip of chips) {
      const stateKey = alertStates[chip.key] ?? null;
      if (!stateKey) continue;
      if (isProviderAlertMuted(alertMutes, chip.key, stateKey)) muted += 1;
      else active += 1;
    }
    return { alertCount: active, mutedAlertCount: muted };
  }, [alertMutes, alertStates, chips]);
  const hasProviderAlert = alertCount > 0;
  const anyCooldown = chips.some((chip) => cooldownForChip(cooldowns, chip.profileId));
  const detailsChip = detailsChipKey
    ? (chips.find((chip) => chip.key === detailsChipKey) ?? null)
    : null;

  useEffect(() => {
    if (!open || !anyCooldown) return;
    setNowTick(Date.now());
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [open, anyCooldown]);

  useEffect(() => {
    setAlertMutes((current) =>
      reconcileProviderAlertMutes(current, alertStates, providerData !== null && accounts !== null),
    );
  }, [accounts, alertStates, providerData]);

  useEffect(() => {
    saveProviderAlertMutes(alertMutes);
  }, [alertMutes]);

  const updateTabScroll = useCallback(() => {
    const list = tabsListRef.current;
    if (!list) return;
    const next = getHorizontalScrollState(list);
    const viewport = list.getBoundingClientRect();
    const hidden = getHiddenHorizontalItemValues({
      viewportLeft: viewport.left,
      viewportRight: viewport.right,
      items: Array.from(list.querySelectorAll<HTMLElement>("[data-status-tab-value]"), (item) => {
        const bounds = item.getBoundingClientRect();
        return {
          value: item.dataset.statusTabValue ?? "",
          left: bounds.left,
          right: bounds.right,
        };
      }),
    });
    setTabScroll((current) =>
      current.canScrollLeft === next.canScrollLeft && current.canScrollRight === next.canScrollRight
        ? current
        : next,
    );
    setHiddenTabValues((current) =>
      current.length === hidden.length && current.every((value, index) => value === hidden[index])
        ? current
        : hidden,
    );
  }, []);

  useEffect(() => {
    if (!open) return;
    const list = tabsListRef.current;
    if (!list) return;

    const frame = window.requestAnimationFrame(updateTabScroll);
    const observer = new ResizeObserver(updateTabScroll);
    observer.observe(list);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [open, tabs, updateTabScroll]);

  const scrollTabs = useCallback((direction: -1 | 1) => {
    const list = tabsListRef.current;
    if (!list) return;
    list.scrollBy({ left: direction * Math.max(180, list.clientWidth * 0.6), behavior: "smooth" });
  }, []);

  const selectOverflowTab = useCallback((value: string) => {
    setSelectedTab(value);
    window.requestAnimationFrame(() => {
      const list = tabsListRef.current;
      const trigger = Array.from(
        list?.querySelectorAll<HTMLElement>("[data-status-tab-value]") ?? [],
      ).find((item) => item.dataset.statusTabValue === value);
      trigger?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    });
  }, []);

  const hiddenTabs = tabs.filter((tab) => hiddenTabValues.includes(tab.value));

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={`group relative flex h-10 w-10 items-center justify-center rounded-xl transition-all ${
              hasProviderAlert
                ? "status-alert-pulse border border-destructive bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90"
                : "topbar-frost"
            } data-[state=open]:border-white data-[state=open]:bg-white data-[state=open]:text-black`}
            aria-label={
              hasProviderAlert
                ? `System and provider status (${alertCount} provider alert${alertCount === 1 ? "" : "s"})`
                : mutedAlertCount > 0
                  ? `System and provider status (${mutedAlertCount} provider alert${mutedAlertCount === 1 ? "" : "s"} muted)`
                : "System and provider status"
            }
            title={
              hasProviderAlert
                ? "Provider alert: open status"
                : mutedAlertCount > 0
                  ? "Provider alerts muted: open status"
                  : "System and provider status"
            }
          >
            <Activity className="h-5 w-5 group-data-[state=open]:text-black" />
            <span
              aria-hidden
              className="pointer-events-none absolute left-1/2 -ml-2 top-full -mt-px hidden h-0 w-0 border-x-[8px] border-x-transparent border-t-[13px] border-t-white origin-top animate-in fade-in-0 zoom-in-50 duration-200 group-data-[state=open]:block"
            />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          sideOffset={HEADER_POPOVER_SIDE_OFFSET}
          className="z-[600] flex max-h-[calc(100vh-5rem)] w-[min(35.7rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-t-none p-0"
        >
          <Tabs value={activeTab} onValueChange={setSelectedTab} className="flex min-h-0 flex-col">
            <div className="shrink-0 border-b border-border px-3 pt-3 pb-2.5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-foreground">Status</span>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    navigate("/settings/providers");
                  }}
                  className="rounded-md p-1 text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
                  title="Manage providers"
                  aria-label="Manage providers"
                >
                  <Cog className="h-4 w-4" />
                </button>
              </div>
              <div className="flex items-center gap-1">
                {(tabScroll.canScrollLeft || tabScroll.canScrollRight) && (
                  <button
                    type="button"
                    onClick={() => scrollTabs(-1)}
                    disabled={!tabScroll.canScrollLeft}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-25"
                    aria-label="Scroll status tabs left"
                    title="Scroll tabs left"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                )}
                <TabsList
                  ref={tabsListRef}
                  onScroll={updateTabScroll}
                  className="min-w-0 flex-1 justify-start"
                  aria-label="System and provider status"
                >
                  {tabs.map((tab) => {
                    const tabAlertState = tab.chip ? (alertStates[tab.chip.key] ?? null) : null;
                    const tabMuteMode = tab.chip
                      ? getProviderAlertMuteMode(alertMutes, tab.chip.key, tabAlertState)
                      : "none";
                    const tabMuted = tabMuteMode !== "none";
                    return (
                      <TabsTrigger
                        key={tab.value}
                        value={tab.value}
                        data-status-tab-value={tab.value}
                        aria-label={`${tab.title}, ${tab.chip ? formatHeaderChipValue(tab.chip) : "status"}`}
                        title={
                          tabMuteMode === "forever"
                            ? `${tab.title}: alerts muted forever`
                            : tabMuted
                              ? `${tab.title}: alert muted until state changes`
                              : tab.title
                        }
                        className="relative min-h-11 shrink-0 px-3 py-1 text-xs"
                      >
                        <ProviderStatusTabLabel tab={tab} />
                        {tabMuted ? (
                          <VolumeX
                            className="absolute right-1 top-1 h-2.5 w-2.5 text-muted-foreground"
                            role="img"
                            aria-label="Alert muted"
                          />
                        ) : tabAlertState ? (
                          <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-destructive" aria-label="Alert" />
                        ) : null}
                      </TabsTrigger>
                    );
                  })}
                </TabsList>
                {(tabScroll.canScrollLeft || tabScroll.canScrollRight) && (
                  <button
                    type="button"
                    onClick={() => scrollTabs(1)}
                    disabled={!tabScroll.canScrollRight}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-25"
                    aria-label="Scroll status tabs right"
                    title="Scroll tabs right"
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>
                )}
                {hiddenTabs.length > 0 && (
                  <DropdownMenu modal={false}>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        aria-label="Show hidden status tabs"
                        title="More status tabs"
                      >
                        <MoreVertical className="h-4 w-4" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="z-[650] min-w-44">
                      {hiddenTabs.map((tab) => {
                        const tabAlertState = tab.chip ? (alertStates[tab.chip.key] ?? null) : null;
                        const tabMuted = tab.chip
                          ? getProviderAlertMuteMode(alertMutes, tab.chip.key, tabAlertState) !== "none"
                          : false;
                        return (
                          <DropdownMenuItem
                            key={tab.value}
                            onSelect={() => selectOverflowTab(tab.value)}
                            className="min-h-11 gap-3"
                          >
                            <ProviderStatusTabLabel tab={tab} align="start" />
                            {tabMuted ? (
                              <VolumeX className="ml-auto h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                            ) : tabAlertState ? (
                              <span className="ml-auto h-1.5 w-1.5 rounded-full bg-destructive" aria-label="Alert" />
                            ) : null}
                          </DropdownMenuItem>
                        );
                      })}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            </div>

            <div className="min-h-0 overflow-y-auto">
              {tabs.map((tab) => {
                const chip = tab.chip;
                return (
                  <TabsContent key={tab.value} value={tab.value} className="mt-0">
                    {chip ? (
                      <ProviderStatusTab
                        chip={chip}
                        cooled={cooldownForChip(cooldowns, chip.profileId)}
                        alertStateKey={alertStates[chip.key] ?? null}
                        alertMuteMode={getProviderAlertMuteMode(
                          alertMutes,
                          chip.key,
                          alertStates[chip.key] ?? null,
                        )}
                        nowTick={nowTick}
                        onClose={() => setOpen(false)}
                        onMuteUntilChange={() => {
                          const stateKey = alertStates[chip.key] ?? null;
                          if (!stateKey) return;
                          setAlertMutes((current) =>
                            withProviderAlertMute(current, chip.key, stateKey),
                          );
                        }}
                        onMuteForever={() => {
                          setAlertMutes((current) =>
                            withProviderAlertMuteForever(current, chip.key),
                          );
                        }}
                        onUnmuteAlert={() => {
                          setAlertMutes((current) =>
                            withoutProviderAlertMute(current, chip.key),
                          );
                        }}
                        onOpenDetails={() => {
                          setOpen(false);
                          setDetailsChipKey(chip.key);
                        }}
                      />
                    ) : (
                      <HeaderSystemTab
                        stats={stats}
                        clients={clients}
                        onClose={() => setOpen(false)}
                      />
                    )}
                  </TabsContent>
                );
              })}
            </div>
          </Tabs>
        </PopoverContent>
      </Popover>

      {detailsChip?.account && (detailsChip.account.email || detailsChip.account.planLabel) && (
        <ProviderDetailModal
          open={Boolean(detailsChipKey)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setDetailsChipKey(null);
          }}
          providerId={detailsChip.account.provider}
          account={detailsChip.account}
          title={providerPanelLabel(detailsChip.provider?.displayName ?? detailsChip.family)}
          planTier={planTierLabel(detailsChip.account)}
        />
      )}
    </>
  );
}

function ProviderUsagePanel({ provider }: { provider: ProviderUsageSnapshot }) {
  if (provider.error && provider.windows.length === 0) {
    return (
      <div className="px-3 py-3">
        <p className="text-xs text-muted-foreground">{provider.error}</p>
      </div>
    );
  }

  return (
    <div className="px-3 py-3 space-y-2">
      {provider.windows.map((w, i) => {
        const clamped = Math.max(0, Math.min(100, Math.round(w.usedPercent)));
        return (
          <div key={`${w.label}-${i}`}>
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs font-medium text-foreground">{w.label}</span>
              <span className="text-xs tabular-nums text-muted-foreground">{clamped}%</span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${usageBarColor(clamped)}`}
                style={{ width: `${clamped}%` }}
              />
            </div>
            {w.resetAt != null && w.resetAt > 0 && (
              <div className="text-[10px] text-muted-foreground/60 mt-0.5">{formatResetTime(w.resetAt)}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}


export default function Layout() {
  const navigate = useNavigate();
  const location = useLocation();
  const isMobile = useIsMobile();
  const offlineReadingMode = useOfflineReadingMode();
  // When the mobile chat/preview switcher is showing the Preview full-screen,
  // hide the bottom tab bar and drop its reserved padding so the preview owns
  // the whole viewport. (Set by ChatArtifactWorkspace via an external store -- it
  // lives below this Layout's RightPanelProvider, so it can't share that context.)
  const previewFullscreen = useMobilePreviewActive();
  const mobilePreviewActive = isMobile && previewFullscreen;
  // Hide the bottom tab bar while the OS keyboard is open on mobile (the host
  // moves the composer up itself; the bar would otherwise float over the
  // keyboard). keyboardOpen is focus-based, so gate it on isMobile -- desktop
  // focuses text fields without a keyboard. The <main> padding (below) also
  // drops its bar reservation and safe-area inset when keyboardOpen, so the
  // composer sits flush on the keyboard with no empty band.
  const keyboardOpen = useKeyboardOpen();
  const hideBottomBar =
    offlineReadingMode || mobilePreviewActive || (isMobile && keyboardOpen);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  // Continue-reading mode removes every navigation surface. Close an open
  // mobile drawer during render so it cannot reappear when Easy recovers.
  if (offlineReadingMode && mobileMenuOpen) setMobileMenuOpen(false);

  const agents = useAgentList();
  useJobHealthCheck();
  const jobsApi = useJobsApi();
  const agentIds = useMemo(() => agents.map((a) => a.id), [agents]);
  const { stats } = useHeaderStats(agentIds);
  const usageSubtitle = usePageSubtitle("/usage");
  const jobDetailSubtitle = usePageSubtitle(location.pathname);

  const [indexedCount, setIndexedCount] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    jobsApi.getSearchIndexerStatus().then((status: SearchIndexerStatus) => {
      if (!cancelled && status.ok && status.documents) {
        setIndexedCount(status.documents.total);
      }
    });
    return () => { cancelled = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const startSubtitle = indexedCount !== null
    ? `${indexedCount.toLocaleString()} indexed item${indexedCount !== 1 ? "s" : ""}`
    : undefined;

  const dynamicInfo: Record<string, { title: string; subtitle?: string }> = {
    "/": { title: "Search Chats", subtitle: startSubtitle },
    "/agents": { title: "Agents", subtitle: `${agents.length} agent${agents.length !== 1 ? "s" : ""} configured` },
    "/skills": { title: "Skills" },
    "/usage": { title: "Usage", subtitle: usageSubtitle },
  };

  const { activeSession, resetChat, chatTitle, setChatTitle } = useSession();
  const { settings: siteSettings, initials, derivedAvatarUrl, siteLogoUrl, userAvatarUrl, topbarLogoUrl, ready: siteReady } = useSiteSettings();
  // Same precedence as the Sidebar user-card: uploaded avatar (hosted
  // /__branding__/user-avatar.png, or the optimistic just-cropped dataURL)
  // wins, then the Gravatar derived from userName, then initials. Two failure
  // flags so a 404 on the hosted asset or a Gravatar miss falls through
  // instead of showing a broken <img>.
  const uploadedTopbarAvatarSrc = siteSettings.userAvatarDataUrl ?? userAvatarUrl;
  const [topbarAvatarFailed, setTopbarAvatarFailed] = useState(false);
  const [topbarGravatarFailed, setTopbarGravatarFailed] = useState(false);
  useEffect(() => {
    setTopbarAvatarFailed(false);
    setTopbarGravatarFailed(false);
  }, [uploadedTopbarAvatarSrc, derivedAvatarUrl]);
  const mobileAvatarSrc =
    (!topbarAvatarFailed ? uploadedTopbarAvatarSrc : undefined)
    ?? (!topbarGravatarFailed ? derivedAvatarUrl : null)
    ?? null;

  /*
   * Topbar color resolution. When `siteSettings.topbarColor` is unset
   * we keep the default `hsl(var(--brand-950))` so the design ships
   * unchanged. When set, we use the operator-chosen color and compute
   * a perceived-luminance check to decide whether the topbar should
   * render in dark-mode contrast (white icons/text) or light-mode
   * contrast (dark icons/text). Hex parsing covers the common picker
   * output; anything else falls through to dark-mode contrast.
   */
  // Accent-color runtime override. The operator's branding choice
  // turns into an `H S% L%` triplet that we slap onto :root as
  // `--brand-icon`, so every consumer that reads
  // `hsl(var(--brand-icon))` (sidebar nav icons, pills, the right-
  // panel toggle, voice button, sparkle FAB, status chips) picks up
  // the brand without per-consumer rewires. Cleared on unmount or
  // when the operator clears their accent setting so the default
  // figma-token value (#5354D8 indigo) wins again.
  useEffect(() => {
    const triplet = colorToHslTriplet(siteSettings.accentColor);
    const root = document.documentElement;
    if (triplet) {
      root.style.setProperty("--brand-icon", triplet);
    } else {
      root.style.removeProperty("--brand-icon");
    }
    return () => { root.style.removeProperty("--brand-icon"); };
  }, [siteSettings.accentColor]);

  // Auto-contrast for the frosted icon buttons. Unlike the rest of the
  // topbar chrome (logo, title) which sits on the LEFT side where
  // `topbarColor` dominates, the icon cluster sits on the RIGHT side
  // where the gradient has resolved to `--brand-icon` (the accent
  // colour). So contrast off the accent first, fall back to the
  // topbar colour, then to "dark → white" for the default navy. The
  // existing `topbar-dark` / `topbar-light` heuristic still drives the
  // left-side chrome — this one is dedicated to the right-side cluster
  // so the two ends of the gradient can disagree on contrast (e.g. a
  // cream topbar with a dark purple accent) without one being unreadable.
  const frostIconAutoTriplet = useMemo<string>(() => {
    const candidates = [siteSettings.accentColor, siteSettings.topbarColor];
    for (const color of candidates) {
      if (!color) continue;
      const trimmed = color.trim();
      const hex = trimmed.startsWith("#") ? trimmed.slice(1) : null;
      if (!hex || (hex.length !== 3 && hex.length !== 6)) continue;
      const norm = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
      const r = parseInt(norm.slice(0, 2), 16) / 255;
      const g = parseInt(norm.slice(2, 4), 16) / 255;
      const b = parseInt(norm.slice(4, 6), 16) / 255;
      if ([r, g, b].some((v) => Number.isNaN(v))) continue;
      const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      // White vs the light-mode `--foreground` token (232 21% 6%) so
      // dark icons stay design-token-consistent with the rest of the app.
      return luminance < 0.72 ? "0 0% 100%" : "232 21% 6%";
    }
    // Fallback when neither colour is set by the operator: read the resolved
    // `--brand-icon` CSS variable (the gradient's right-edge colour, where
    // the icon cluster actually sits) and base contrast on its real lightness
    // rather than guessing "default = navy = dark". This keeps the cluster
    // readable when theme tokens push the default brand-icon lighter.
    if (typeof window !== "undefined") {
      try {
        const resolved = getComputedStyle(document.documentElement)
          .getPropertyValue("--brand-icon")
          .trim();
        // Triplet format: `H S% L%`. Lightness alone is a good enough
        // contrast proxy here — luminance would need to round-trip via RGB.
        const parts = resolved.split(/\s+/);
        if (parts.length >= 3) {
          const lightnessPct = parseFloat(parts[2]);
          if (!Number.isNaN(lightnessPct)) {
            return lightnessPct < 60 ? "0 0% 100%" : "232 21% 6%";
          }
        }
      } catch { /* SSR / no CSS context — fall through */ }
    }
    return "0 0% 100%"; // last-resort default: white text
  }, [siteSettings.accentColor, siteSettings.topbarColor]);

  // `--topbar-icon-color`: operator's manual pick wins; otherwise the
  // auto triplet above. We always set the var (instead of removing it
  // when there's no override) so `.topbar-frost` doesn't fall through
  // to `--foreground` — that's the LEFT-side contrast and picks the
  // wrong side of the gradient for these buttons.
  useEffect(() => {
    const triplet = colorToHslTriplet(siteSettings.topbarIconColor) ?? frostIconAutoTriplet;
    const root = document.documentElement;
    root.style.setProperty("--topbar-icon-color", triplet);
    return () => { root.style.removeProperty("--topbar-icon-color"); };
  }, [siteSettings.topbarIconColor, frostIconAutoTriplet]);

  const topbarBg = siteSettings.topbarColor || "hsl(var(--brand-950))";
  // Founder request: the company's primary colour (the Topbar colour) fills the
  // bar from the left edge (over the sidebar, "where the line stops" ~= the
  // default sidebar width) and fades into the secondary colour (the Accent
  // colour) toward the content side. Both are operator-chosen.
  const topbarBackground = `linear-gradient(to right, ${topbarBg} 0px, ${topbarBg} 264px, hsl(var(--brand-icon)) 560px)`;
  const topbarIsDark = useMemo(() => {
    const color = siteSettings.topbarColor?.trim();
    if (!color) return true; // default navy is dark
    const hex = color.startsWith("#") ? color.slice(1) : null;
    if (!hex || (hex.length !== 3 && hex.length !== 6)) return true;
    const norm = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
    const r = parseInt(norm.slice(0, 2), 16) / 255;
    const g = parseInt(norm.slice(2, 4), 16) / 255;
    const b = parseInt(norm.slice(4, 6), 16) / 255;
    if ([r, g, b].some((v) => Number.isNaN(v))) return true;
    // Rec. 709 relative luminance. Threshold raised from 0.55 to 0.72 so
    // medium-saturated brand colours (purples, teals, indigos around the
    // 0.55–0.7 luminance band) classify as "dark enough for white text"
    // and stay readable. The previous 0.55 cutoff was the human midpoint
    // for greys but flipped too easily on saturated colours, leaving the
    // frosted icon buttons rendering with dark glyphs that disappear into
    // the topbar gradient.
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return luminance < 0.72;
  }, [siteSettings.topbarColor]);
  const gw = useContext(GatewayContext);
  const { pins, pin, unpin } = usePinnedSessions();
  const pinnedKeys = useMemo(() => new Set(pins.map((p) => p.sessionKey)), [pins]);

  // Fetch title + metadata from session_index whenever the active session changes.
  const [chatDate, setChatDate] = useState<string | null>(null);
  const fetchSessionMeta = useCallback(() => {
    if (!activeSession?.key) { setChatDate(null); return; }
    gw.request("session_index.get", { sessionKey: activeSession.key }).then((res) => {
      if (res.ok && res.payload) {
        const row = (res.payload as { session?: { title?: string; pinLabel?: string; updatedAt?: string; lastTextAt?: string; createdAt?: string } }).session;
        if (row) {
          const rawTitle = row.title || row.pinLabel;
          const title = rawTitle ? cleanTitle(rawTitle) : null;
          if (title) setChatTitle(title);
          // Prefer lastTextAt (actual message time) over updatedAt (bumped by any metadata write)
          setChatDate(row.lastTextAt || row.createdAt || null);
        }
      }
    }).catch(() => {});
  }, [activeSession?.key, gw, setChatTitle]);

  useEffect(() => { fetchSessionMeta(); }, [fetchSessionMeta]);

  // Refresh title when session_index emits an update (rename, auto-title, pin label change).
  useOrchestrationEvents(useCallback((event) => {
    if (event.type === "session_index.updated") fetchSessionMeta();
  }, [fetchSessionMeta]));

  const isChatRoute = location.pathname === "/" || location.pathname.startsWith("/chat/");

  // Pin spinner state -- stays true until pinnedKeys actually changes
  const [pinBusy, setPinBusy] = useState(false);
  const pinBusyRef = useRef(false);
  useEffect(() => {
    if (pinBusyRef.current) {
      pinBusyRef.current = false;
      setPinBusy(false);
    }
  }, [pinnedKeys]);

  // Inline rename state for chat header
  const [renamingChat, setRenamingChat] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameCancelledRef = useRef(false);

  const startRenameChat = useCallback(() => {
    renameCancelledRef.current = false;
    setRenameValue(chatTitle || "");
    setRenamingChat(true);
    setTimeout(() => renameInputRef.current?.focus(), 50);
  }, [chatTitle]);

  const confirmRenameChat = useCallback(() => {
    const trimmed = renameValue.trim();
    if (trimmed && activeSession) {
      setChatTitle(trimmed);
      void renameSession(gw, activeSession.key, trimmed);
    }
    setRenamingChat(false);
  }, [renameValue, activeSession, gw, setChatTitle]);

  const cancelRenameChat = useCallback(() => {
    renameCancelledRef.current = true;
    setRenamingChat(false);
  }, []);

  const handleRenameBlur = useCallback(() => {
    if (!renameCancelledRef.current) {
      confirmRenameChat();
    }
  }, [confirmRenameChat]);

  const searchScopeTitles: Record<string, string> = {
    agents: "Search Agents",
    jobs: "Search Jobs",
    tasks: "Search Tasks",
    sessions: "Search Chats",
    files: "Search Files",
  };
  const searchScope = new URLSearchParams(location.search).get("scope") ?? "";
  const searchTitle = searchScopeTitles[searchScope] ?? "Search";

  const info = location.pathname.startsWith("/agents/")
    ? { title: "Agent Detail" }
    : location.pathname.startsWith("/jobs/")
    ? { title: "Job Detail", subtitle: jobDetailSubtitle }
    : location.pathname.startsWith("/workspaces/")
    ? { title: "Workspace", subtitle: jobDetailSubtitle }
    : location.pathname.startsWith("/chat/")
    ? { title: "Chat" }
    : location.pathname === "/search"
    ? { title: searchTitle }
    : location.pathname.startsWith("/settings")
    ? { title: "Settings", subtitle: "Gateway and platform configuration" }
    : location.pathname.startsWith("/cron/")
    ? { title: "Scheduled Jobs", subtitle: "Run history" }
    : dynamicInfo[location.pathname] ?? pageInfo[location.pathname] ?? { title: "Page" };

  const showJobsBackButton = location.pathname.startsWith("/jobs/");
  const showAgentsBackButton = location.pathname.startsWith("/agents/");
  const showWorkspacesBackButton = location.pathname.startsWith("/workspaces/");

  // Contextual search -- placeholder depends on current page
  const isOnSearch = location.pathname === "/search";
  const path = location.pathname;

  // ── Centred-search overflow guard ────────────────────────────────────
  // The search pill is absolutely centred, so a crowded right icon cluster
  // (or a long left title) can slide underneath it. Measure both clusters
  // and size the centred slot to the gap that clears BOTH sides; when even
  // a minimum-usable input doesn't fit, collapse the pill to the search
  // icon (the same one the <lg breakpoint uses). Never collapse on /search
  // itself -- the header input IS the page's query field there.
  const SEARCH_MIN_PX = 180;
  const SEARCH_MAX_PX = 320; // matches the pill's max-w-xs cap
  const topbarHeaderRef = useRef<HTMLElement>(null);
  const topbarLeftRef = useRef<HTMLDivElement>(null);
  const topbarRightRef = useRef<HTMLDivElement>(null);
  const [searchSlotPx, setSearchSlotPx] = useState<number | null>(null);
  useEffect(() => {
    const header = topbarHeaderRef.current;
    const left = topbarLeftRef.current;
    const right = topbarRightRef.current;
    if (!header || !left || !right) return;
    const measure = () => {
      const h = header.getBoundingClientRect();
      if (h.width === 0) return;
      const leftEdge = left.getBoundingClientRect().right - h.left;
      const rightEdge = h.right - right.getBoundingClientRect().left;
      const GAP = 16; // breathing room between the pill and each cluster
      const available = Math.max(0, Math.floor(h.width - 2 * (Math.max(leftEdge, rightEdge) + GAP)));
      // Re-render this (large) component only for changes that matter:
      // ignore sub-8px jitter unless it crosses the collapse threshold or
      // the max-width cap (the two boundaries that change what renders).
      setSearchSlotPx((prev) => {
        if (
          prev !== null &&
          Math.abs(prev - available) < 8 &&
          (prev < SEARCH_MIN_PX) === (available < SEARCH_MIN_PX) &&
          (prev >= SEARCH_MAX_PX) === (available >= SEARCH_MAX_PX)
        ) {
          return prev;
        }
        return available;
      });
    };
    // Debounced on resize -- a window drag fires the observer continuously
    // and re-measuring/re-rendering per tick was visibly jerky. Immediate on
    // mount so the first paint doesn't flash an unsized pill.
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(measure, 50);
    };
    measure();
    const ro = new ResizeObserver(schedule);
    ro.observe(header);
    ro.observe(left);
    ro.observe(right);
    return () => {
      window.clearTimeout(timer);
      ro.disconnect();
    };
  }, []);
  // Collapse on /search too: keeping a near-zero-width pill alive there let
  // its inner icons poke out between the header buttons. The icon button
  // stays visible (highlighted) on /search so search still reads as active;
  // the scope bar below carries the page.
  const searchCollapsed = searchSlotPx !== null && searchSlotPx < SEARCH_MIN_PX;

  // Pages where the header search filters in-place (no navigate to /search)
  const isFilterablePage =
    path === "/jobs" || path === "/agents" || path === "/skills" || path === "/activity"
    || path === "/workspaces" || path.startsWith("/workspaces/");

  const searchScopePlaceholders: Record<string, string> = {
    agents: "Search agents...",
    jobs: "Search jobs...",
    sessions: "Search chats...",
    messages: "Search messages...",
    files: "Search files...",
  };
  const searchPlaceholder = isOnSearch
    ? (searchScopePlaceholders[searchScope] ?? "Search everything...")
    : path.startsWith("/jobs")
    ? "Search jobs and tasks..."
    : path.startsWith("/agents")
    ? "Search agents..."
    : path === "/activity"
    ? "Search messages..."
    : path === "/skills"
    ? "Search skills..."
    : path.startsWith("/workspaces/")
    ? "Search files... (* and ? wildcards)"
    : path === "/workspaces"
    ? "Search workspaces..."
    : path === "/usage"
    ? "Search usage..."
    : path === "/"
    ? "Search chats..."
    : "Search...";

  // Shared header search context -- pages read this for live filtering
  const headerSearch = useHeaderSearch();

  // When on /search, sync the header input with ?q= in the URL
  const [searchParams, setSearchParams] = useSearchParams();
  const [headerQuery, setHeaderQuery] = useState(searchParams.get("q") ?? "");
  const inputRef = useRef<HTMLInputElement>(null);

  // Keep headerQuery in sync when URL changes or page changes
  useEffect(() => {
    if (isOnSearch) {
      setHeaderQuery(searchParams.get("q") ?? "");
    } else if (isFilterablePage) {
      // Keep the local input value from headerSearch context
      setHeaderQuery(headerSearch.query);
    } else {
      setHeaderQuery("");
    }
  }, [isOnSearch, isFilterablePage, searchParams, headerSearch.query]);

  // Clear the shared search context when navigating away from a filterable page
  const prevPathRef = useRef(path);
  useEffect(() => {
    const prevPath = prevPathRef.current;
    prevPathRef.current = path;
    const wasFilterable =
      prevPath === "/jobs" || prevPath === "/agents" || prevPath === "/skills" || prevPath === "/activity"
      || prevPath === "/workspaces" || prevPath.startsWith("/workspaces/");
    if (wasFilterable && prevPath !== path) {
      headerSearch.setQuery("");
    }
  }, [path, headerSearch]);

  // Auto-focus the header input when navigating to /search or a filterable page
  useEffect(() => {
    if (isOnSearch) inputRef.current?.focus();
  }, [isOnSearch]);

  const isSearchActive = isOnSearch || isFilterablePage;

  // Site-assist panel offsets: push shifts the whole shell, squeeze narrows
  // only <main>. Both are 0 when the panel is closed or overlaying. While the
  // operator drags the panel's resize handle the margin transition is
  // suspended so the page tracks the handle 1:1.
  const {
    shellOffsetPx: assistShellOffsetPx,
    mainOffsetPx: assistMainOffsetPx,
    isResizing: assistResizing,
  } = useSiteAssist();
  const assistTransitionCls = assistResizing ? "" : " transition-[margin-right] duration-200";

  const handleHeaderSearchChange = (value: string) => {
    setHeaderQuery(value);
    if (isOnSearch) {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set("q", value); else next.delete("q");
        return next;
      }, { replace: true });
    }
    if (isFilterablePage) {
      headerSearch.setQuery(value);
    }
  };

  return (
    <SidebarCollapseProvider>
    <div
      className={`flex flex-col bg-background overflow-hidden${assistTransitionCls}`}
      style={{
        height: "calc(100dvh - var(--debug-panel-h, 0px))",
        marginTop: "var(--debug-panel-h, 0px)",
        // Site-assist push: the whole shell (topbar included) shifts left
        // so the panel gets a full-height column.
        marginRight: assistShellOffsetPx ? `${assistShellOffsetPx}px` : undefined,
        // CSS var consumed by floating UI (ChatWidget FAB, scroll-to-bottom,
        // etc.) so they lift above the bottom-tab nav on mobile and sit
        // flush with the page edge on desktop.
        ["--mobile-fab-bottom" as string]:
          isMobile && !offlineReadingMode
            ? `${BOTTOM_TAB_BAR_HEIGHT_PX + 16}px`
            : "1.5rem",
      }}
    >
      {/*
       * Figma: the topbar spans the full viewport width with the Easy
       * wordmark on the far left, centered pill search, and the right
       * cluster (notes / inbox / task chip / usage). The sidebar lives
       * BELOW the topbar (top:92px in Figma's Frame 38), so we structure
       * the layout as column [header | row [sidebar | main]] rather than
       * the older row [sidebar | column [header | main]].
       */}
      {/*
       * Topbar background color is operator-configurable via
       * Settings → Branding → Topbar color. When unset, falls back to
       * the default `hsl(var(--brand-950))` navy so the design stays
       * the same out-of-the-box. We compute a relative luminance for
       * the chosen color and toggle the `topbar-dark` / `topbar-light`
       * class — that swaps the CSS variables driving icon + text
       * contrast (defined in index.css) so a white wordmark stays
       * readable on a dark color and flips to dark on a light color.
       */}
      <header
        ref={topbarHeaderRef}
        // On mobile, while the fullscreen Preview tab is active, the topbar
        // slides up out of view: animating margin-top to minus its own height
        // moves it off-screen AND reclaims its space in a single transition, so
        // the content fills in behind it. A back-out easing gives a small
        // overshoot "bounce" when Chat reveals it again (invisible on the way
        // out). The bottom tab bar slides down at the same time.
        className={`${topbarIsDark ? "topbar-dark" : "topbar-light"} relative h-[var(--topbar-height)] shrink-0 border-b border-border flex items-center px-4 md:px-6 gap-3 md:gap-4 z-30 transition-[margin-top] duration-300 ease-[cubic-bezier(0.34,1.56,0.64,1)]${mobilePreviewActive ? " mt-[calc(var(--topbar-height)*-1)]" : ""}`}
        style={{ background: topbarBackground }}
      >
        {/*
         * Topbar logo. Sized against the 64px topbar token: max-h 40px
         * leaves 24px of vertical gutter (12px top + 12px bottom), and
         * the wrapping button gets overflow-hidden so a tall upload
         * can't bleed past the topbar border. If your uploaded logo is
         * dark on transparent, upload a light variant to Settings ->
         * Branding -> "Topbar logo" so it reads on the navy bar.
         */}
        <button
          type="button"
          onClick={() => { resetChat(); if (location.pathname !== "/" || location.search) navigate("/"); }}
          className="shrink-0 mr-2 md:mr-4 flex items-center cursor-pointer rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-ring h-full overflow-hidden"
          title="Home"
        >
          {!siteReady ? (
            // Hold the slot blank until settings hydrate so we don't flash the
            // wordmark and then swap in the logo on every load.
            <span className="inline-block h-[28px] md:h-[40px]" aria-hidden />
          ) : (topbarLogoUrl || siteLogoUrl || siteSettings.topbarLogoDataUrl || siteSettings.siteLogoDataUrl) ? (
            <img
              // Prefer the hosted dedicated topbar wordmark, then the hosted site
              // logo, then any legacy inline dataURL still present on an older
              // gateway (the dataURLs are no longer sent on the wire).
              src={topbarLogoUrl ?? siteLogoUrl ?? siteSettings.topbarLogoDataUrl ?? siteSettings.siteLogoDataUrl}
              alt={siteSettings.siteName}
              style={{ "--logo-scale": String(siteSettings.logoScale ?? 1) } as React.CSSProperties}
              className="max-h-[calc(28px*var(--logo-scale))] md:max-h-[calc(40px*var(--logo-scale))] max-w-[calc(160px*var(--logo-scale))] md:max-w-[calc(260px*var(--logo-scale))] w-auto h-auto object-contain animate-logo-pop"
              draggable={false}
              onError={(e) => {
                // Forward-only fallback chain: topbar wordmark → hosted site logo →
                // legacy inline dataURL (older gateways only). Advance by where we
                // currently are (compared against the resolved absolute src), so a
                // failed source is never re-selected — a plain "first that differs"
                // walk would ping-pong between two failing hosted URLs forever.
                const abs = (u?: string) => { try { return u ? new URL(u, window.location.href).href : undefined; } catch { return u; } };
                const cur = e.currentTarget.src;
                let next: string | undefined;
                if (topbarLogoUrl && cur === abs(topbarLogoUrl)) next = siteLogoUrl ?? siteSettings.siteLogoDataUrl;
                else if (siteLogoUrl && cur === abs(siteLogoUrl)) next = siteSettings.siteLogoDataUrl;
                if (next && abs(next) !== cur) e.currentTarget.src = next;
              }}
            />
          ) : siteSettings.siteName.trim().toLowerCase() !== "easy" ? (
            /* No logo but a company name is set — show the name as the wordmark. */
            <span className="text-[18px] md:text-[24px] font-extrabold tracking-tight text-white truncate max-w-[160px] md:max-w-[260px]">
              {siteSettings.siteName}
            </span>
          ) : (
            /* Text fallback at the same visual scale as a real wordmark. */
            <EasyWordmark className="text-[18px] md:text-[24px]" />
          )}
        </button>
          <div ref={topbarLeftRef} className="min-w-0 flex items-center gap-2">
            {offlineReadingMode ? null : <SidebarRestoreButton />}
            {showJobsBackButton && (
              <button
                onClick={() => navigate("/jobs")}
                className="flex items-center justify-center w-7 h-7 rounded-xl hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
                title="Back to Jobs"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            {showAgentsBackButton && (
              <button
                onClick={() => navigate("/agents")}
                className="flex items-center justify-center w-7 h-7 rounded-xl hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
                title="Back to Agents"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            {showWorkspacesBackButton && (
              <button
                onClick={() => navigate("/workspaces")}
                className="flex items-center justify-center w-7 h-7 rounded-xl hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
                title="Back to Workspaces"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            <div className="flex items-center gap-2 min-w-0">
              {isChatRoute && chatTitle && !renamingChat ? (
                <>
                  {activeSession && (
                    <button
                      disabled={pinBusy}
                      onClick={() => {
                        const key = activeSession.key;
                        setPinBusy(true);
                        pinBusyRef.current = true;
                        void (pinnedKeys.has(key) ? unpin(key) : pin(key, chatTitle));
                      }}
                      className={`flex items-center justify-center w-7 h-7 rounded hover:bg-accent transition-colors shrink-0 ${
                        pinBusy ? "opacity-60" : pinnedKeys.has(activeSession.key) ? "text-primary" : "text-muted-foreground hover:text-foreground"
                      }`}
                      title={pinnedKeys.has(activeSession.key) ? "Unpin" : "Pin"}
                    >
                      {pinBusy
                        ? <Loader2 className="w-4 h-4 animate-spin" />
                        : <Pin className={`w-4 h-4 ${pinnedKeys.has(activeSession.key) ? "fill-current" : ""}`} />
                      }
                    </button>
                  )}
                  <div className="min-w-0">
                    <button
                      onClick={startRenameChat}
                      className="text-sm font-semibold text-foreground truncate max-w-[110px] sm:max-w-[200px] hover:text-primary transition-colors leading-tight"
                      title="Click to rename"
                    >
                      {chatTitle}
                    </button>
                    {chatDate && (
                      <p className="text-[11px] text-muted-foreground leading-tight">
                        {formatAge(Date.now() - new Date(chatDate).getTime())}
                      </p>
                    )}
                  </div>
                </>
              ) : isChatRoute && renamingChat ? (
                <div className="flex items-center gap-1">
                  <input
                    ref={renameInputRef}
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") { e.preventDefault(); confirmRenameChat(); }
                      else if (e.key === "Escape") cancelRenameChat();
                    }}
                    onBlur={handleRenameBlur}
                    className="text-sm font-semibold bg-muted rounded px-2 py-0.5 text-foreground outline-none focus:ring-1 focus:ring-ring max-w-[200px]"
                    maxLength={64}
                  />
                  <button
                    onMouseDown={(e) => { e.preventDefault(); confirmRenameChat(); }}
                    className="text-primary hover:text-primary/80"
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onMouseDown={(e) => { e.preventDefault(); cancelRenameChat(); }}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : isOnSearch ? (
                /*
                 * /search: keep the inline search input on mobile (so users
                 * on a phone still get a keyboard surface) AND whenever the
                 * centred pill is collapsed by a crowded topbar -- an icon
                 * alone would leave nowhere to type the query.
                 */
                <div className={`${searchCollapsed ? "" : "lg:hidden"} flex-1 min-w-0`}>
                  <div className="relative rounded-xl">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[hsl(var(--topbar-icon-color))]" />
                    <input
                      ref={inputRef}
                      type="search"
                      enterKeyHint="search"
                      value={headerQuery}
                      onChange={(e) => handleHeaderSearchChange(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                      placeholder={searchPlaceholder}
                      className="w-full h-9 rounded-xl pl-9 pr-3 text-sm text-[hsl(var(--topbar-icon-color))] placeholder:text-[hsl(var(--topbar-icon-color)/0.6)] bg-muted outline-none"
                      autoFocus
                    />
                  </div>
                </div>
              ) : null /*
                  Page title (info.title/info.subtitle) intentionally
                  removed from the topbar per operator feedback — the
                  sidebar's active nav item already shows what page you're
                  on, so the title was redundant and stole horizontal
                  space the logo wants. Chat-route title + pin + back
                  arrows above are kept because they're functional, not
                  decorative.
                */}
            </div>
          </div>
          {/* Centred search -- absolutely positioned so left/right items can't
              push it. Its width is capped to the measured gap that clears both
              clusters (searchSlotPx); when even a minimum-usable input can't
              fit it collapses to the icon button below. */}
          <div
            className={`absolute left-1/2 -translate-x-1/2 max-w-xs pointer-events-none transition-[width] duration-200 ease-out ${searchSlotPx === null ? "w-full" : ""} ${searchCollapsed ? "hidden" : ""}`}
            style={searchSlotPx === null ? undefined : { width: Math.min(SEARCH_MAX_PX, Math.max(SEARCH_MIN_PX, searchSlotPx)) }}
          >
            <div className="pointer-events-auto mx-auto">
              {/* Full input on lg+, hidden below */}
              <div className={`hidden lg:block relative rounded-xl ${isOnSearch ? "search-border-glow" : ""}`}>
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[hsl(var(--topbar-icon-color))] z-[2]" />
                <input
                  type="text"
                  value={isSearchActive ? headerQuery : ""}
                  onChange={(e) => handleHeaderSearchChange(e.target.value)}
                  onFocus={() => { if (!isSearchActive) navigate(isChatRoute ? "/search?scope=sessions" : "/search"); }}
                  placeholder={searchPlaceholder}
                  className={`relative z-[1] w-full h-10 rounded-xl pl-9 pr-9 text-sm text-[hsl(var(--topbar-icon-color))] placeholder:text-[hsl(var(--topbar-icon-color)/0.6)] outline-none ${isOnSearch ? "bg-transparent cursor-text" : isFilterablePage ? "topbar-frost cursor-text" : "topbar-frost cursor-pointer"}`}
                  readOnly={!isSearchActive}
                />
                <button
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[hsl(var(--topbar-icon-color))] hover:opacity-80 transition-opacity z-[2]"
                  title="Search everything"
                  onClick={() => navigate("/search")}
                >
                  <SlidersHorizontal className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
          <div className="flex-1" />
          {/* Right cluster wrapped so the overflow guard can measure its
              extent; the inner gap mirrors the header's own. */}
          <div ref={topbarRightRef} className="flex items-center gap-3 md:gap-4 shrink-0 self-stretch">
          <button
            onClick={() => navigate("/search")}
            title="Search"
            aria-label="Search"
            className={`${searchCollapsed ? "" : "lg:hidden"} flex items-center justify-center w-8 h-8 rounded-lg hover:bg-accent transition-colors text-[hsl(var(--topbar-icon-color))] hover:opacity-80 ${isOnSearch ? "hidden" : ""}`}
          >
            <Search className="w-4 h-4" />
          </button>
          <NotesButton />
          <OperatorInbox />
          {/*
           * Mobile-only user avatar. Desktop already shows the same avatar in
           * the sidebar header (Sidebar.tsx ~line 716); on phones the sidebar
           * doesn't render, so the operator had no signal of who's signed in.
           * Tap routes to /settings (the Branding -> Your profile screen is
           * where this avatar comes from in the first place).
           */}
          <button
            type="button"
            onClick={() => navigate("/settings")}
            className="md:hidden shrink-0 w-9 h-9 rounded-full bg-sidebar-primary text-sidebar-primary-foreground flex items-center justify-center overflow-hidden hover:bg-sidebar-primary/90 transition-colors"
            title={siteSettings.userName || "Profile"}
            aria-label={siteSettings.userName ? `Open profile (${siteSettings.userName})` : "Open profile"}
          >
            {mobileAvatarSrc ? (
              <img
                src={mobileAvatarSrc}
                alt=""
                className="w-full h-full object-cover"
                draggable={false}
                onError={() => {
                  // Advance one rung: hosted/uploaded avatar → Gravatar → initials.
                  if (uploadedTopbarAvatarSrc && !topbarAvatarFailed) setTopbarAvatarFailed(true);
                  else setTopbarGravatarFailed(true);
                }}
              />
            ) : (
              <span className="text-xs font-bold tracking-wider">{initials}</span>
            )}
          </button>
          {/* Status consolidates system activity, gateway clients, and every
              provider usage panel. Resources remains a separate quick read. */}
          <div className="hidden md:flex items-center gap-3 md:gap-4 text-sm">
            <HeaderStatusIndicator stats={stats} />
            <SystemResourcesChip />
          </div>
          </div>
        </header>
        {/* Bottom row: sidebar (left) + main content (right). The sidebar
            is replaced by a BottomTabBar + MobileMenuSheet on phones (<md). */}
        <div className="flex flex-1 min-h-0 overflow-hidden">
          {!isMobile && !offlineReadingMode ? <Sidebar /> : null}
          <div className="flex-1 flex flex-col min-w-0 relative">
        {isOnSearch && (
          <div className="shrink-0 border-b border-border bg-card z-20 flex justify-center px-6 py-2 overflow-x-auto scrollbar-none">
            <div className="flex gap-1.5 shrink-0">
              {(
                [
                  { key: "", label: "All" },
                  { key: "jobs", label: "Jobs" },
                  { key: "sessions", label: "Chats" },
                  { key: "files", label: "Files" },
                ] as const
              ).map((s) => {
                const isActive = searchScope === s.key;
                return (
                  <button
                    key={s.key}
                    onClick={() => {
                      const next = new URLSearchParams(location.search);
                      if (s.key) next.set("scope", s.key); else next.delete("scope");
                      navigate(`/search?${next.toString()}`, { replace: true });
                    }}
                    className={`px-3 py-1 text-xs font-medium rounded-full transition-colors ${
                      isActive
                        ? "bg-foreground text-background"
                        : "bg-muted text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {s.label}
                  </button>
                );
              })}
            </div>
            {searchScope === "sessions" && agents.length > 0 && (
              <div className="ml-3 flex items-center gap-1.5 rounded-full bg-foreground px-1 py-0.5">
                <Bot className="w-3 h-3 text-background ml-1.5" />
                <select
                  value={new URLSearchParams(location.search).get("agent") ?? ""}
                  onChange={(e) => {
                    const next = new URLSearchParams(location.search);
                    next.set("agent", e.target.value);
                    navigate(`/search?${next.toString()}`, { replace: true });
                  }}
                  className="px-1 py-0.5 text-xs font-medium rounded-full bg-transparent text-background border-none outline-none cursor-pointer"
                >
                  <option value="">All agents</option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>{a.name || a.id}</option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}
        <main
          // Site-assist fallback marker: every routed page advertises its
          // resolved title, so the assistant can locate the operator even on
          // pages without an assist definition.
          data-assist-surface={info.title}
          className={`flex-1 min-h-0 min-w-0 overflow-hidden relative z-10${assistTransitionCls}`}
          style={{
            // Reserve space for the bottom tab bar on mobile. Drop the 64px
            // reservation whenever the bar is hidden (fullscreen Preview, or the
            // keyboard is open). With the keyboard open also drop the safe-area
            // inset -- the home indicator is behind the keyboard -- so the
            // composer sits flush on top of the keyboard with no empty band. The
            // inline transition is mobile-only so it never overrides the desktop
            // assist margin-right transition (assistTransitionCls).
            paddingBottom: !isMobile
              ? undefined
              : keyboardOpen
                ? "0px"
                : hideBottomBar
                  ? "env(safe-area-inset-bottom)"
                  : `calc(env(safe-area-inset-bottom) + ${BOTTOM_TAB_BAR_HEIGHT_PX}px)`,
            // Site-assist squeeze: only the content area narrows; the
            // topbar and sidebar keep their full width.
            marginRight: assistMainOffsetPx ? `${assistMainOffsetPx}px` : undefined,
            ...(isMobile
              ? { transition: "padding-bottom 300ms cubic-bezier(0.34, 1.56, 0.64, 1)" }
              : null),
          }}
        >
          <PluginBanner />
          <PressureBanner />
          {/* Suspense boundary for lazy-loaded route pages (App.tsx). Lives
              around the Outlet so navigation updates immediately while the
              topbar + sidebar stay mounted and the content area clears. */}
          <Suspense
            fallback={
              <div className="h-full w-full" role="status" aria-label="Loading page" />
            }
          >
            <Outlet />
          </Suspense>
          {/* Notes corner peek lives inside <main> so its overflow-hidden
              clips the off-content portion of the sticker, making it look
              like the page corner is tucked behind the sidebar. */}
          {STICKER_CORNER_ENABLED && <NewStickerCorner />}
        </main>
          </div>
        </div>
        {/* Mobile-only shell: tab bar at the bottom + nav drawer for the
            secondary nav, settings, and recent chats. */}
        {isMobile && !offlineReadingMode ? (
          <>
            {/* Kept mounted while previewing so it can slide down (and bounce
                back) rather than vanish. */}
            <BottomTabBar onOpenMenu={() => setMobileMenuOpen(true)} collapsed={hideBottomBar} />
            <MobileMenuSheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen} />
          </>
        ) : null}
      </div>
    </SidebarCollapseProvider>
  );
}
