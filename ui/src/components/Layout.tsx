import { Search, ArrowLeft, SlidersHorizontal, Check, X, ChevronLeft, ChevronRight, ChevronDown, Activity, ExternalLink, RefreshCw, Snowflake, Volume2, VolumeX, MoreVertical } from "lucide-react";
import { useMemo, useState, useEffect, useLayoutEffect, useRef, useCallback, Suspense } from "react";
import { Outlet, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import ModelNewsModal from "@/components/ModelNewsModal";
import { useAgentList } from "@/monitors/hooks";
import { useJobHealthCheck, useJobsApi, useHeaderStats, useProviderUsage, useProviderAccounts, useProviderCooldownState, useProviderHealth, clearAccountCooldown, type SearchIndexerStatus, type ProviderUsageSummary, type ProviderUsageSnapshot, type ProviderAccount, type ProviderAccountsMap } from "@/gateway/jobsApi";
import {
  formatProviderUsageBalance,
  formatProviderUsageFreshness,
  providerUsageAccountIssue,
  type ProviderAccountCooldown,
  type ProviderAccountIssue,
} from "@/gateway/providerUsage";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useRoutingApi } from "@/gateway/routing";
import { CONNECTIONS_PAGE_LABEL } from "@/components/connections/tabs";
import { ExtraUsageRow } from "@/components/ExtraUsageRow";
import { UsageBar } from "@/components/UsageBar";
import { allAccountsOperatorDisabled, isDisableStanding, providerFamilySwitchedOff } from "@/gateway/providerAccounts";
import { toast } from "sonner";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { MOBILE_ASSIST_TABS_HEIGHT_PX, useMobileAssistTabsVisible } from "@/site-assist/SiteAssistMobileTabs";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { useOfflineReadingMode } from "@/contexts/OfflineReadingModeContext";
import { useAnyVoiceSessionActive } from "@/contexts/VoiceSessionContext";
import { colorToHslTriplet } from "@/lib/brand-color";
import { formatDurationSpan } from "@/lib/duration";
import OperatorInbox from "./OperatorInbox";
import { NotesButton } from "./notes/NotesButton";
import { NewStickerCorner, STICKER_CORNER_ENABLED } from "./notes/NewStickerCorner";
import { PluginBanner } from "./setup/PluginBanner";
import { PressureBanner } from "./system-resources/PressureBanner";
import { SafeModeBanner } from "./system-resources/SafeModeBanner";
import { SystemResourcesChip } from "./system-resources/SystemResourcesChip";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import Sidebar from "./sidebar/Sidebar";
import { SidebarRestoreButton } from "./sidebar/SidebarRestoreButton";
import AdminSidebar from "./sidebar/AdminSidebar";
import { useTheme } from "next-themes";
import { isAdminPath } from "@/lib/admin-routes";
import { useDevMode } from "@/contexts/DevModeContext";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { searchAdminPages } from "@/lib/admin-search";
import { SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";
import { ADMIN_SIDEBAR_RAIL_WIDTH, useAdminSidebar } from "@/contexts/AdminSidebarContext";
import { ProviderDetailModal, providerStatusUrl } from "./ProviderDetailModal";
import {
  PassthroughIndicatorView,
  PassthroughTabLabel,
  useGatewayClients,
} from "./PassthroughIndicator";
import { useIsMobile } from "@/hooks/use-mobile";
import { usePresentation } from "@/contexts/PresentationContext";
import { useMobilePreviewActive } from "@/lib/mobile-preview-store";
import { useKeyboardOpen } from "@/hooks/use-keyboard-open";
import { useAlertAttention } from "@/hooks/use-alert-attention";
import { useHaptic } from "@/hooks/use-haptic";
import BottomTabBar, { BOTTOM_TAB_BAR_HEIGHT_PX } from "./mobile/BottomTabBar";
import CompactLayout from "./CompactLayout";
import MobileSidebarDrawer from "./mobile/MobileSidebarDrawer";
import { StatusBarFill } from "./mobile/StatusBarFill";
import { HeaderMenuScrim } from "./HeaderMenuScrim";
import { HeaderSelectedCaret } from "./HeaderSelectedCaret";
import { ProjectSelector } from "./ProjectSelector";
import { ChatAgentFilter } from "./search/ChatAgentFilter";
import { ResponsiveTab } from "./ui/responsive-tab-header";
import { useProject } from "@/contexts/ProjectContext";
import { AnthropicBurst, OpenAISwirl } from "./icons/ProviderIcons";
import { getHiddenHorizontalItemValues, getHorizontalScrollState } from "@/lib/horizontal-scroll";
import { HEADER_POPOVER_MARKER, HEADER_POPOVER_SIDE_OFFSET } from "@/lib/header-popover";
import {
  firstDegradedProviderTabValue,
  providerStatusTabClassName,
} from "@/lib/provider-status-tabs";
import { finishSidebarNavigation } from "@/lib/sidebar-navigation";
import {
  getProviderAlertMuteMode,
  isProviderAlertMuted,
  loadProviderAlertMutes,
  reconcileProviderAlertMutes,
  saveProviderAlertMutes,
  withProviderAlertMute,
  withProviderAlertMuteForever,
  withProviderAlertsSeen,
  withoutProviderAlertMute,
  type ProviderAlertMuteMode,
  type ProviderAlertMutes,
  type ProviderAlertStates,
} from "@/lib/provider-alert-mutes";
import { usePromptCaptureEnabled } from "@/hooks/usePromptCaptureEnabled";

const pageInfo: Record<string, { title: string; subtitle?: string }> = {
  "/": { title: "Search Chats" },
  "/activity": { title: "Messages", subtitle: "Operator inbox and history" },
  "/admin/usage": { title: "Usage" },
  "/admin/usage/calls": { title: "API calls", subtitle: "Individual calls through the LLM endpoints" },
  "/admin": { title: "Admin", subtitle: "Installation configuration and supervision" },
  "/admin/branding": { title: "Branding", subtitle: "How this installation looks to everyone" },
  "/admin/user": { title: "User", subtitle: "Your contact card and theme" },
  "/admin/gateway": { title: "Runtime", subtitle: "Connection, restart and session settings" },
  "/admin/providers": { title: "Providers", subtitle: "Connected model providers and accounts" },
  "/admin/models": { title: "Agent Models", subtitle: "Model chain, effort and routing rules" },
  "/admin/models/effort": { title: "Agent Models", subtitle: "Model chain, effort and routing rules" },
  "/admin/models/routing": { title: "Agent Models", subtitle: "Model chain, effort and routing rules" },
  "/admin/models/simulate": { title: "Agent Models", subtitle: "Model chain, effort and routing rules" },
  "/admin/models/web-search": { title: "Agent Models", subtitle: "The model agents search the web with" },
  "/admin/images": { title: "Image Models", subtitle: "The model that creates new images" },
  "/admin/images/vision": { title: "Image Models", subtitle: "The model that describes images agents are sent" },
  "/admin/embedding-models": { title: "Embedding Models", subtitle: "The default model for anything that embeds text" },
  "/admin/voice": { title: "Voice Models", subtitle: "The models agents speak, listen and hold calls with" },
  "/admin/voice/health": { title: "Voice Models", subtitle: "Voice health and each agent's voice" },
  "/admin/judgement-models": { title: "Judgement Models", subtitle: "The model the judge tool answers with" },
  "/admin/search": { title: "Chat Index", subtitle: "Your chat list and what your agents can search" },
  "/admin/development-testing": { title: "Development Testing", subtitle: "Internal test surfaces" },
  "/admin/devices": { title: "Devices", subtitle: "Paired devices and access" },
  "/admin/agent-sharing": { title: CONNECTIONS_PAGE_LABEL, subtitle: "Agents shared between installations" },
  "/admin/agent-sharing/shared-with-you": { title: CONNECTIONS_PAGE_LABEL, subtitle: "Agents shared between installations" },
  "/admin/agent-sharing/requests": { title: CONNECTIONS_PAGE_LABEL, subtitle: "Agents shared between installations" },
  "/admin/agent-sharing/public-links": { title: CONNECTIONS_PAGE_LABEL, subtitle: "Agents shared between installations" },
  "/admin/agent-sharing/people": { title: CONNECTIONS_PAGE_LABEL, subtitle: "Agents shared between installations" },
  "/admin/voice-harness": { title: "Voice Harness", subtitle: "Voice bot test harness" },
  "/trash": { title: "Trash", subtitle: "Deleted chats" },
  "/search": { title: "Search" }, // overridden by dynamic scope title below
  "/workspaces": { title: "Workspaces", subtitle: "Manage workspaces and cloud storage" },
  "/cron": { title: "Scheduled Jobs", subtitle: "Scheduled tasks and automations" },
  "/jobs": { title: "Jobs", subtitle: "Search and manage jobs" },
  "/manage/flows": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/library": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/runs": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/providers": { title: "Flows", subtitle: "Flow management" },
  "/admin/alerts": { title: "Alerts", subtitle: "Reply channels and routing" },
  "/manage/contacts": { title: "Contacts", subtitle: "Lists, contacts, and how to reach them" },
  "/manage/active-agents/by-project": { title: "Active Agents", subtitle: "Live conversations by project" },
  "/admin/webhooks": { title: "Webhooks", subtitle: "Inbound HTTP endpoints across one-shot, flow triggers, and consumers" },
  "/admin/endpoints": { title: "LLM Endpoints", subtitle: "OpenAI- and Anthropic-compatible raw model streams, not Easy agents or sandboxed sessions" },
  "/admin/api-keys": { title: "API keys", subtitle: "Keys external apps authenticate with" },
  "/admin/api-keys/mcp": { title: "API keys", subtitle: "Keys external apps authenticate with" },
  "/admin/mcp": { title: "MCP", subtitle: "Connect a coding harness" },
  "/admin/channels": { title: "Messaging", subtitle: "Connected platforms and accounts" },
  "/admin/phone-lines": { title: "Phone lines", subtitle: "Telephone lines and the calls they carried" },
  "/admin/observe": { title: "Observe", subtitle: "Trace viewer over captured LLM calls" },
  "/admin/resources": { title: "Resources", subtitle: "CPU, memory, and runtime resource usage" },
  "/admin/fold": { title: "Fold", subtitle: "Search indexing and token usage" },
  "/admin/engram": { title: "Engram", subtitle: "Memory sleep queue, safety, and scheduling" },
  "/admin/engram/history": { title: "Engram", subtitle: "Memory sleep run history" },
  "/admin/engram/settings": { title: "Engram", subtitle: "Memory sleep safeguards and scheduling" },
  "/admin/vault": { title: "Vault", subtitle: "Encrypted credentials and secure notes" },
  "/admin/vault/items": { title: "Vault", subtitle: "Encrypted credentials and secure notes" },
  "/admin/vault/requests": { title: "Vault", subtitle: "Access requests" },
  "/admin/vault/activity": { title: "Vault", subtitle: "Sharing history and audit" },
  "/admin/backups": { title: "Backups", subtitle: "Export and restore platform state" },
  "/debug/sessions": { title: "Conversations", subtitle: "Conversation inspector" },
  "/admin/logs": { title: "System Logs", subtitle: "Runtime and plugin logs" },
};

/**
 * Pages whose own list the header input filters, rather than running a global
 * search. ONE table, because the same list is asked three things: is this page
 * filterable, is the page we just left part of the same list, and what should
 * the box say. Kept apart, a page added to one and missed in another either
 * cannot be searched, keeps a stale query after you leave it, or sits under a
 * box still offering to search the previous page.
 *
 * `group` ties the tabs of one list together so moving between them keeps the
 * query; anything with its own group clears, because a query typed for agents
 * means nothing on contacts.
 *
 * The placeholder names the page in the words the menu uses, so the box says
 * what it will actually search. Detail routes are deliberately absent: they
 * show one item, there is nothing on them to filter, and the box is inactive
 * there anyway.
 */
/**
 * Alert notices in the header's provider dropdown. They use a deeper red than
 * the --destructive default (which is a red-500), matching the All-projects
 * pill in the project selector -- the lighter red read as pink against the
 * popover. Dark mode stays on red-400: a 700 there is unreadable.
 */
const PROVIDER_ALERT_NOTICE_CLASS =
  "h-full rounded-md border border-red-700/30 bg-red-700/10 px-2.5 py-2 text-xs leading-snug "
  + "text-red-700 dark:border-red-400/30 dark:bg-red-400/10 dark:text-red-400";

const HEADER_SEARCH_PAGES: ReadonlyArray<{
  match: (path: string) => boolean;
  group: string;
  placeholder: string;
}> = [
  {
    match: (p) => p === "/jobs" || p.startsWith("/jobs/view"),
    group: "jobs",
    placeholder: "Search Jobs...",
  },
  {
    match: (p) => [
      "/manage/flows",
      "/manage/flows/library",
      "/manage/flows/runs",
      "/manage/flows/providers",
      "/manage/flows/configs",
    ].includes(p),
    group: "flows",
    placeholder: "Search Flows...",
  },
  {
    match: (p) => p === "/automations" || p.startsWith("/automations/"),
    group: "automations",
    placeholder: "Search Automations...",
  },
  { match: (p) => p === "/agents", group: "agents", placeholder: "Search Agents..." },
  { match: (p) => p === "/admin/skills", group: "skills", placeholder: "Search Skills..." },
  { match: (p) => p === "/activity", group: "activity", placeholder: "Search Messages..." },
  {
    match: (p) => p.startsWith("/workspaces/"),
    group: "workspace-files",
    placeholder: "Search Files... (* and ? wildcards)",
  },
  { match: (p) => p === "/workspaces", group: "workspaces", placeholder: "Search Files..." },
  { match: (p) => p === "/manage/memories", group: "memories", placeholder: "Search Memories..." },
  { match: (p) => p === "/manage/contacts", group: "contacts", placeholder: "Search Contacts..." },
  {
    match: (p) => p === "/admin/agent-sharing/people",
    group: "connections-people",
    placeholder: "Search People & Agents...",
  },
  { match: (p) => p === "/cron", group: "cron", placeholder: "Search Scheduled..." },
];

function headerSearchPage(path: string) {
  return HEADER_SEARCH_PAGES.find((page) => page.match(path));
}

function isHeaderFilterablePath(path: string): boolean {
  return headerSearchPage(path) !== undefined;
}

/** Tabs of one list share a group, so moving between them keeps the query. */
function headerSearchGroup(path: string): string {
  return headerSearchPage(path)?.group ?? path;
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

/** Friendly label for the usage-panel header. The runtime reports the ChatGPT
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

/** Marketed ChatGPT plan tiers, mirroring the runtime's onboard-auth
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
 *  account carries -- mirrors the runtime's detectClaudeMaxTier. */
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
 *  Prefers the runtime's branded planLabel (dropping the leading provider word,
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
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 mt-1 text-xs text-muted-foreground/70">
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

/** Signed-in identity block for a subscription provider: custom name, email (or plan tier
 *  when the email is absent), the branded plan tier as a badge, org name, and
 *  the status line. The raw rate tier is intentionally not shown -- the plan
 *  tier ("Max 20x", "Pro", ...) conveys it in human terms. */
function AccountSummary({
  account,
  heading,
  onOpenDetails,
}: {
  account: ProviderAccount;
  heading: string;
  onOpenDetails: () => void;
}) {
  const tier = planTierLabel(account);
  const verified = !!account.email && detailFlag(account, "emailVerified");
  // Never render a blank identity row: fall back to the plan tier when a
  // sign-in path returned no email.
  const primary = account.customName ?? account.email ?? tier ?? account.planLabel;

  // The whole block opens the full-detail modal; the chevron signals it.
  return (
    <button
      type="button"
      onClick={onOpenDetails}
      title="View full account details"
      className="group h-full w-full px-3 pb-2 pt-3 text-left transition-colors hover:bg-accent/40"
    >
      <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/60">
        {heading}
      </div>
      <div className="flex items-center gap-1.5">
        {/* ChatGPT exposes emailVerified via details; Claude doesn't. */}
        {verified && (
          <Check className="w-3 h-3 shrink-0 text-[hsl(var(--status-done))]" aria-label="Email verified" />
        )}
        <span className="text-[13px] font-medium text-foreground truncate" title={primary}>
          {primary}
        </span>
        {/* Branded plan tier -- a separate chip only when an email leads. */}
        {tier && (account.customName || account.email) && (
          <span className="shrink-0 rounded-full bg-primary/10 text-primary text-xs font-semibold px-1.5 py-0.5 leading-none">
            {tier}
          </span>
        )}
        <ChevronRight className="w-3.5 h-3.5 ml-auto shrink-0 text-muted-foreground/40 group-hover:text-muted-foreground transition-colors" />
      </div>
      {account.orgName && (
        <div className="text-xs text-muted-foreground/70 mt-0.5 break-words">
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
 * runtime's session list, across three rolling windows (1h / 24h / 7d) in one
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

/** Map a header dropdown name to the runtime provider id its account lives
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

type HeaderProviderFamily =
  | "Claude"
  | "ChatGPT"
  | "Kimi Code"
  | "Kimi API"
  | "Ollama"
  | "Grok";

/** Provider ids (runtime provider strings) that back each header meter chip. */
const CHIP_PROVIDER_IDS: Partial<Record<HeaderProviderFamily, string[]>> = {
  Claude: ["anthropic"],
  ChatGPT: ["openai-codex", "openai"],
  "Kimi Code": ["kimi", "kimi-code", "kimi-coding"],
  "Kimi API": ["moonshot"],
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
  family: HeaderProviderFamily;
  profileId?: string;
  provider: ProviderUsageSnapshot | null;
  percents: number[];
  max: number;
  tokenUsage: SessionTokenUsage | null;
  account: ProviderAccount | null;
};

/**
 * Build the header usage chips: one per connected account for the OAuth
 * subscription families (Claude / ChatGPT), plus provider-wide Kimi Code and
 * Kimi API indicators. The runtime emits one OAuth usage
 * snapshot per account, each carrying a `profileId`. Each becomes a chip; the
 * chips are deliberately unlabelled (the account is shown in the dropdown), so
 * multiple accounts of one provider read as a tight cluster of usage numbers.
 * The cheap account projection owns immediate add/remove topology. An OAuth
 * subscription without a usage snapshot still gets a neutral placeholder until
 * the single rate-limit-sensitive usage read completes. Kimi Code is an
 * API-key-authenticated subscription meter; Kimi API is a pay-as-you-go balance.
 * Ollama / Grok stay a single token-aggregate chip each.
 *
 * Pure (no hooks) so the per-account fan-out can be unit-tested directly.
 */
export function buildHeaderChips(args: {
  providers: ProviderUsageSnapshot[];
  accounts: ProviderAccountsMap | null;
  ollamaTokens: SessionTokenUsage | null;
  grokTokens: SessionTokenUsage | null;
  /** Injectable clock: a timed operator disable expires by derivation, so the
   *  filter below needs a "now" the tests can pin. */
  now?: number;
}): HeaderChip[] {
  const { providers, accounts, ollamaTokens, grokTokens } = args;
  const now = args.now ?? Date.now();

  const familyChips = (family: "Claude" | "ChatGPT"): HeaderChip[] => {
    const ids = CHIP_PROVIDER_IDS[family] ?? [];
    const matchesFamily = (provider: string) => ids.includes(provider.toLowerCase());
    // Two shapes of operator intent, both hiding: the whole provider switched
    // off, or every one of its accounts switched off individually.
    if (providerFamilySwitchedOff(accounts, matchesFamily)) return [];
    if (allAccountsOperatorDisabled(accounts, matchesFamily, now)) return [];
    const snaps = providers.filter((provider) => matchesFamily(provider.provider));
    const makeChip = (
      snap: ProviderUsageSnapshot | null,
      account: ProviderAccount | null,
      profileId?: string,
    ): HeaderChip => {
      const percents = snap?.windows.length ? pickHeaderWindows(snap.windows) : [];
      return {
        key: profileId ?? snap?.profileId ?? `${family}:${snap?.provider ?? account?.provider}`,
        family,
        profileId: profileId ?? snap?.profileId,
        provider: snap,
        percents,
        max: percents.length > 0 ? Math.max(...percents) : 0,
        tokenUsage: null,
        account,
      };
    };

    if (!accounts) {
      return snaps.map((snap) => makeChip(snap, null, snap.profileId));
    }

    const familyAccounts = Object.entries(accounts.byProfile).filter(
      ([, account]) => account.profileSource === "oauth" && matchesFamily(account.provider),
    );
    // One chip per account, so the operator's intent has to be read per
    // account too. The all-accounts check above only fires when EVERY account
    // of the family is off, which a family spanning two provider ids rarely is
    // -- one live `openai` key kept both switched-off `openai-codex` chips on
    // screen. An account switched off can serve nothing, so its own chip goes.
    const liveAccounts = familyAccounts.filter(
      ([, account]) => !isDisableStanding(account.disabled, now),
    );
    const configured = accounts.providerIds.some(matchesFamily);

    // Some older runtime snapshots had no profileId. When exactly one account
    // exists, attach that legacy snapshot to it instead of rendering a duplicate.
    const legacySnap =
      liveAccounts.length === 1 ? snaps.find((snap) => !snap.profileId) : undefined;
    const usedSnaps = new Set<ProviderUsageSnapshot>();
    const chips = liveAccounts.map(([profileId, account]) => {
      const snap = snaps.find((candidate) => candidate.profileId === profileId) ?? legacySnap ?? null;
      if (snap) usedSnaps.add(snap);
      return makeChip(snap, account, profileId);
    });

    // A configured key-based profile may have no account identity row. Preserve
    // its usage snapshot. Once account rows exist for this family they are the
    // authority, so unmatched stale profile snapshots are dropped immediately.
    if (familyAccounts.length === 0 && configured) {  // deliberately not liveAccounts
      for (const snap of snaps) {
        if (!usedSnaps.has(snap)) {
          chips.push(
            makeChip(
              snap,
              snap.profileId
                ? (accounts.byProfile[snap.profileId] ?? null)
                : accountForDropdown(family, accounts.byProvider),
              snap.profileId,
            ),
          );
        }
      }
    }

    return chips;
  };

  const kimiChip = (family: "Kimi Code" | "Kimi API"): HeaderChip[] => {
    const ids = CHIP_PROVIDER_IDS[family] ?? [];
    const snap = providers.find((provider) => ids.includes(provider.provider.toLowerCase()));
    const configured = (accounts?.providerIds ?? []).some((provider) =>
      ids.includes(provider.toLowerCase()),
    );
    // Once onboard.status is available it is authoritative. Do not keep a
    // removed provider visible from a stale usage snapshot.
    if ((accounts && !configured) || (!accounts && !snap)) {
      return [];
    }
    if (allAccountsOperatorDisabled(accounts, (provider) => ids.includes(provider.toLowerCase()), now)) {
      return [];
    }
    const percents = snap?.windows.length ? pickHeaderWindows(snap.windows) : [];
    return [
      {
        key: family,
        family,
        provider: snap ?? null,
        percents,
        max: percents.length > 0 ? Math.max(...percents) : 0,
        tokenUsage: null,
        account: null,
      },
    ];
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
    ...kimiChip("Kimi Code"),
    ...kimiChip("Kimi API"),
    ...tokenChip("Ollama", "ollama", ollamaTokens),
    ...tokenChip("Grok", "xai", grokTokens),
  ];
}

/**
 * The provider id a chip belongs to, for ordering only.
 *
 * Deliberately separate from `providerStatusId`, which answers a different
 * question (which vendor status page to link to) and would start offering one
 * for Ollama if this were folded into it.
 */
export function headerChipProviderId(chip: HeaderChip): string | undefined {
  const direct = chip.provider?.provider ?? chip.account?.provider;
  if (direct) return direct.toLowerCase();
  const ids = CHIP_PROVIDER_IDS[chip.family];
  if (ids?.length) return ids[0];
  if (chip.family === "Ollama") return "ollama";
  if (chip.family === "Grok") return "xai";
  return undefined;
}

/**
 * Put the header's provider tabs in the operator's own order.
 *
 * The tabs were built in a hardcoded sequence (Claude, ChatGPT, Kimi, Ollama,
 * Grok) while the Providers page sorts by `providerOrder` from the routing
 * table -- the order the operator set by dragging the cards, and the order the
 * fallback engine actually tries. So the two lists disagreed, and the header
 * gave no clue which provider is first in line.
 *
 * Then by account within a provider, from `accountOrder` -- the per-provider
 * failover order the operator set by dragging account cards, and the order the
 * engine tries them in. Two Claude accounts should read top to bottom here the
 * way they do there.
 *
 * An empty or absent order (older runtime, routing store unavailable) leaves
 * the built-in sequence alone rather than shuffling toward some default.
 */
export function sortHeaderChipsByProviderOrder(
  chips: HeaderChip[],
  providerOrder: readonly string[],
  accountOrder: Record<string, string[]> = {},
): HeaderChip[] {
  const hasAccountOrder = Object.keys(accountOrder).length > 0;
  if (providerOrder.length === 0 && !hasAccountOrder) return chips;
  const rank = new Map(providerOrder.map((id, index) => [id.toLowerCase(), index]));
  const rankOf = (chip: HeaderChip): number => {
    const id = headerChipProviderId(chip);
    const found = id === undefined ? undefined : rank.get(id);
    // Anything the operator has not ranked sorts after everything they have,
    // which is what the Providers page does with the same list.
    return found ?? providerOrder.length;
  };
  const accountRankOf = (chip: HeaderChip): number => {
    const providerId = headerChipProviderId(chip);
    const order = providerId === undefined ? undefined : accountOrder[providerId];
    if (!order || !chip.profileId) return Number.MAX_SAFE_INTEGER;
    const index = order.indexOf(chip.profileId);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return chips
    .map((chip, index) => ({ chip, index }))
    .sort((a, b) =>
      rankOf(a.chip) - rankOf(b.chip)
      || accountRankOf(a.chip) - accountRankOf(b.chip)
      || a.index - b.index)
    .map((entry) => entry.chip);
}

export type HeaderStatusTab = {
  value: string;
  label: string;
  title: string;
  chip: HeaderChip;
};

/** The background-services tab. Not a provider, so it is not built from a chip
 *  and carries no mute control: there is nothing about it to alert on. */
export const BACKGROUND_STATUS_TAB_VALUE = "background";

const STATUS_TAB_WIDTH_PX = 72;
const STATUS_TAB_GAP_PX = 6;
/** Enough for the identity block and an alert to share the subscription row
 *  before flex-wrap drops the alert onto its own line. Only a floor: the panel
 *  grows with the tab strip, and is capped at the viewport (minus a gutter) so
 *  a phone gets a panel that fits rather than one that overflows. */
const STATUS_PANEL_MIN_WIDTH_PX = 380;
const STATUS_PANEL_HORIZONTAL_CHROME_PX = 26;

/** Repeated provider families keep one tab per account, with a short numeric
 * suffix so no account disappears into an aggregate. */
export function buildHeaderStatusTabs(chips: HeaderChip[]): HeaderStatusTab[] {
  const totals = new Map<HeaderChip["family"], number>();
  for (const chip of chips) totals.set(chip.family, (totals.get(chip.family) ?? 0) + 1);

  const seen = new Map<HeaderChip["family"], number>();
  return chips.map((chip): HeaderStatusTab => {
    const index = (seen.get(chip.family) ?? 0) + 1;
    seen.set(chip.family, index);
    const label =
      chip.account?.customName?.trim() ||
      ((totals.get(chip.family) ?? 0) > 1 ? `${chip.family} ${index}` : chip.family);
    const identity =
      chip.account?.customName ?? chip.account?.email ?? chip.account?.planLabel;
    return {
      value: `provider:${chip.key}`,
      label,
      title: identity ? `${chip.family}: ${identity}` : chip.family,
      chip,
    };
  });
}

/** The compact value shown beside the original provider glyph in a status tab. */
export function formatHeaderChipValue(chip: HeaderChip): string {
  if (chip.provider?.error?.trim() === "Signed out") return "–";
  if (chip.provider?.balance && chip.percents.length === 0) {
    return formatProviderUsageBalance(chip.provider.balance);
  }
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
  if (family === "Kimi Code" || family === "Kimi API") {
    return (
      <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-neutral-950">
        <img src="/provider-logos/kimi.svg" alt="" aria-hidden className="h-3.5 w-3.5 object-contain" />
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
  showName = true,
}: {
  tab: HeaderStatusTab;
  align?: "center" | "start";
  showName?: boolean;
}) {
  return (
    <span
      className={`flex min-w-0 flex-col gap-1 leading-none ${
        align === "start" ? "items-start" : "items-center"
      }`}
    >
      {showName ? (
        <span className="max-w-20 truncate text-xs font-medium text-muted-foreground">
          {tab.label}
        </span>
      ) : null}
      <span
        className={`inline-flex tabular-nums tracking-tight ${
          showName
            ? "items-center gap-1.5 text-xs font-bold"
            : "flex-col items-center gap-1 text-xs font-semibold"
        }`}
      >
        <ProviderStatusGlyph family={tab.chip.family} />
        <span>{formatHeaderChipValue(tab.chip)}</span>
      </span>
    </span>
  );
}

function ProviderAlertMuteControl({
  providerName,
  alertStateKey,
  muteMode,
  onMuteForever,
  onUnmute,
}: {
  providerName: string;
  alertStateKey: string | null;
  muteMode: ProviderAlertMuteMode;
  onMuteForever: () => void;
  onUnmute: () => void;
}) {
  const permanentlyMuted = muteMode === "forever";
  const label = permanentlyMuted
    ? `Unmute ${providerName} alerts`
    : `Mute ${providerName} alerts permanently`;

  return (
    <button
      type="button"
      onClick={permanentlyMuted ? onUnmute : onMuteForever}
      className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
        permanentlyMuted
          ? "bg-muted text-muted-foreground hover:bg-accent hover:text-foreground"
          : alertStateKey
            ? "text-destructive hover:bg-destructive/10"
            : "text-muted-foreground/60 hover:bg-accent hover:text-foreground"
      }`}
      aria-label={label}
      aria-pressed={permanentlyMuted}
      title={label}
    >
      {permanentlyMuted ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
    </button>
  );
}

export type ResolvedHeaderProviderAlert =
  | { kind: "issue"; issue: NonNullable<ProviderUsageSnapshot["issue"]> }
  | { kind: "error"; error: string }
  | { kind: "cooldown"; cooldown: ProviderAccountCooldown }
  | { kind: "usage" };

/** Resolve one account's overlapping status feeds into one operator action.
 * A rate-limit issue and its matching usage cooldown are the same incident, so
 * the cooldown panel owns that state. Credential and other actionable failures
 * remain distinct and take precedence over a simultaneous cooldown. */
export function resolveHeaderProviderAlert(
  chip: HeaderChip,
  cooled: ProviderAccountCooldown | null,
  healthIssue: ProviderAccountIssue | null = null,
): ResolvedHeaderProviderAlert | null {
  const usageIssue = chip.provider ? providerUsageAccountIssue(chip.provider) : null;
  // Router-owned health is the current local account state. The external usage
  // snapshot is slower and may still describe the credential before a repair.
  const issue = healthIssue ?? usageIssue;

  if (issue && !(cooled && issue.reason === "rate_limit")) {
    return { kind: "issue", issue };
  }

  // New snapshots separate refresh failures from account health. Ignore the
  // duplicated legacy error when refreshIssue says this is only a stale read.
  const providerError = chip.provider?.refreshIssue ? null : chip.provider?.error?.trim();
  if (providerError && !issue) {
    return { kind: "error", error: providerError };
  }

  if (cooled) {
    return { kind: "cooldown", cooldown: cooled };
  }

  if (issue) {
    return { kind: "issue", issue };
  }

  if (chip.max >= 85) {
    return { kind: "usage" };
  }

  return null;
}

/** A stable alert signature. Usage percentage ticks stay in the same red state;
 * recovery or a newly resolved operator action produces a different state. */
export function headerChipAlertStateKey(
  chip: HeaderChip,
  cooled: ProviderAccountCooldown | null,
  healthIssue: ProviderAccountIssue | null = null,
): string | null {
  const alert = resolveHeaderProviderAlert(chip, cooled, healthIssue);
  if (!alert) return null;
  if (alert.kind === "issue") return `issue:${alert.issue.reason}:${alert.issue.title}`;
  if (alert.kind === "error") return `error:${alert.error}`;
  if (alert.kind === "cooldown") {
    return `cooldown:${alert.cooldown.reason}:${alert.cooldown.until}`;
  }
  return "usage:red";
}

/** A provider alert is an error, active account cooldown, or usage at 85%+. */
export function headerChipHasAlert(
  chip: HeaderChip,
  cooled: ProviderAccountCooldown | null,
  healthIssue: ProviderAccountIssue | null = null,
): boolean {
  return headerChipAlertStateKey(chip, cooled, healthIssue) !== null;
}

function TokenUsagePanel({ name, tokenUsage }: { name: string; tokenUsage: SessionTokenUsage | null }) {
  if (!tokenUsage || tokenUsage.week.totalTokens === 0) {
    return (
      <div className="px-3 py-3">
        <p className="text-[13px] text-muted-foreground">
          No usage tracked yet. Once {name} runs a request through the runtime, usage will appear here.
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
            <span className="text-[13px] font-medium text-foreground">{label}</span>
            <span className="text-[13px] tabular-nums font-semibold text-foreground">
              {bucket.totalTokens > 0 ? formatTokenCount(bucket.totalTokens) : "—"}
            </span>
          </div>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>tokens</span>
            <span className="tabular-nums">
              {bucket.sessionCount} session{bucket.sessionCount === 1 ? "" : "s"}
            </span>
          </div>
        </div>
      ))}
      <p className="text-xs text-muted-foreground/70 pt-1 border-t border-border">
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
        : chip.family === "Kimi Code"
          ? "kimi"
          : chip.family === "Kimi API"
            ? "moonshot"
        : chip.family === "Grok"
          ? "xai"
          : undefined)
  );
}

function ProviderStatusTab({
  chip,
  cooled,
  healthIssue,
  alertStateKey,
  nowTick,
  onClose,
  onOpenDetails,
  onStatusRefresh,
}: {
  chip: HeaderChip;
  cooled: ProviderAccountCooldown | null;
  healthIssue: ProviderAccountIssue | null;
  alertStateKey: string | null;
  nowTick: number;
  onClose: () => void;
  onOpenDetails: () => void;
  onStatusRefresh: () => void;
}) {
  const gw = useGateway();
  const resolvedAlert = resolveHeaderProviderAlert(chip, cooled, healthIssue);
  const providerError = resolvedAlert?.kind === "error" ? resolvedAlert.error : null;
  const providerIssue = resolvedAlert?.kind === "issue" ? resolvedAlert.issue : null;
  const resolvedCooldown = resolvedAlert?.kind === "cooldown" ? resolvedAlert.cooldown : null;
  const signedOut = providerError === "Signed out";
  const showAlertNotice = resolvedAlert !== null;
  const statusId = providerStatusId(chip);
  const statusUrl = statusId ? providerStatusUrl(statusId) : undefined;
  const panelTitle = providerPanelLabel(chip.provider?.displayName ?? chip.family);

  return (
    <div>
      {/* Identity on the left, any alert on the right of the same row. The
          alert used to be a full-width band under the row, which pushed the
          usage meters -- the reason the panel is open -- below the fold. The
          two are siblings rather than nested because the cooldown alert owns a
          button and the identity block is itself one. flex-wrap keeps this
          honest when the panel is at its narrowest: the alert drops onto its
          own line rather than crushing the account name. */}
      <div className="flex flex-wrap items-stretch border-b border-border">
        <div className="min-w-0 flex-[1_1_11rem]">
          {chip.account && (chip.account.customName || chip.account.email || chip.account.planLabel) ? (
            <AccountSummary
              account={chip.account}
              heading={panelTitle}
              onOpenDetails={onOpenDetails}
            />
          ) : (
            <div className="px-3 pt-3 pb-1.5 text-[11px] uppercase tracking-wider text-muted-foreground/60 font-semibold">
              {panelTitle}
            </div>
          )}
        </div>

        {showAlertNotice && (
          <div className="min-w-0 flex-[1_1_10rem] self-center p-2">
            {providerError || providerIssue ? (
              <div className={PROVIDER_ALERT_NOTICE_CLASS}>
                <div className="flex items-start gap-2">
                  <X className="mt-px h-4 w-4 shrink-0 opacity-90" />
                  <div className="min-w-0">
                    {providerIssue ? (
                      <>
                        <div className="font-medium">{providerIssue.title}</div>
                        <div>{providerIssue.message}</div>
                        {providerIssue.detail && (
                          <div className="mt-0.5 break-words opacity-80">{providerIssue.detail}</div>
                        )}
                      </>
                    ) : signedOut ? (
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
            ) : resolvedCooldown ? (
              <div className={PROVIDER_ALERT_NOTICE_CLASS}>
                <div className="flex items-start gap-2">
                  <Snowflake className="mt-px h-4 w-4 shrink-0 opacity-90" />
                  <div className="min-w-0">
                    <div>Paused, over its usage limit.</div>
                    <div>
                      Back in{" "}
                      <span className="font-semibold tabular-nums">
                        {formatRemaining(resolvedCooldown.until - nowTick)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await clearAccountCooldown(gw, resolvedCooldown.profileId);
                          onStatusRefresh();
                          toast.success(`${chip.family} cooldown cleared`);
                        } catch (error) {
                          toast.error(
                            `Couldn't clear ${chip.family} cooldown: ${error instanceof Error ? error.message : String(error)}`,
                          );
                        }
                      }}
                      className="mt-1.5 inline-flex items-center rounded-md border border-red-700/40 px-2 py-0.5 text-xs font-medium transition-colors hover:bg-red-700/15 dark:border-red-400/40 dark:hover:bg-red-400/15"
                    >
                      Clear cooldown
                    </button>
                  </div>
                </div>
              </div>
            ) : alertStateKey ? (
              <div className={PROVIDER_ALERT_NOTICE_CLASS}>
                <div className="flex items-start gap-2">
                  <Activity className="mt-px h-4 w-4 shrink-0 opacity-90" />
                  <div className="min-w-0">
                    <div className="font-medium">Usage alert</div>
                    <div>Provider usage is at 85% or above.</div>
                  </div>
                </div>
              </div>
            ) : null}

          </div>
        )}
      </div>

      {chip.provider ? (
        <ProviderUsagePanel provider={chip.provider} />
      ) : chip.account ? (
        <div className="px-3 py-3">
          <p className="text-[13px] text-muted-foreground">Usage information is not available yet.</p>
        </div>
      ) : (
        <TokenUsagePanel name={chip.family} tokenUsage={chip.tokenUsage} />
      )}

      {statusUrl && (
        <a
          href={statusUrl}
          target="_blank"
          rel="noreferrer noopener"
          onClick={onClose}
          className="flex items-center justify-between gap-2 border-t border-border px-3 py-2 text-[13px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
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

function HeaderStatusIndicator() {
  const navigate = useNavigate();
  const { status: gatewayStatus } = useGatewayStatus();
  const { data: providerData, refreshing: usageRefreshing, refetch: refetchProviderUsage } = useProviderUsage();
  const { data: accounts } = useProviderAccounts();
  const { data: cooldowns, refetch: refetchCooldowns } = useProviderCooldownState();
  const { data: providerHealth, refetch: refetchProviderHealth } = useProviderHealth();
  const ollamaTokens = useSessionTokenUsage("ollama");
  const grokTokens = useSessionTokenUsage("xai");
  const [open, setOpen] = useState(false);
  const [selectedTab, setSelectedTab] = useState<string | null>(null);
  const [detailsChipKey, setDetailsChipKey] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [alertMutes, setAlertMutes] = useState<ProviderAlertMutes>(loadProviderAlertMutes);
  const tabsListRef = useRef<HTMLDivElement>(null);
  const [tabScroll, setTabScroll] = useState({ canScrollLeft: false, canScrollRight: false });
  const [hiddenTabValues, setHiddenTabValues] = useState<string[]>([]);

  // The operator's provider order, the same list the Providers page sorts its
  // cards by. Read when the panel opens as well as on connect, so a reorder
  // made on that page is reflected the next time the panel is looked at
  // instead of on the next reload.
  const routingApi = useRoutingApi();
  const [providerOrder, setProviderOrder] = useState<string[]>([]);
  useEffect(() => {
    if (gatewayStatus !== "connected") return;
    let cancelled = false;
    void routingApi.getTable().then(
      (table) => {
        if (!cancelled) setProviderOrder(table.providerOrder ?? []);
      },
      () => { /* routing store unavailable: keep the built-in order */ },
    );
    return () => { cancelled = true; };
  }, [routingApi, gatewayStatus, open]);

  const unorderedChips = useMemo(
    () =>
      buildHeaderChips({
        providers: providerData?.providers ?? [],
        accounts: accounts ?? null,
        ollamaTokens,
        grokTokens,
      }),
    [accounts, grokTokens, ollamaTokens, providerData?.providers],
  );
  const chips = useMemo(
    () => sortHeaderChipsByProviderOrder(unorderedChips, providerOrder, accounts?.accountOrder),
    [unorderedChips, providerOrder, accounts?.accountOrder],
  );
  const tabs = useMemo(() => buildHeaderStatusTabs(chips), [chips]);
  // Polled here rather than inside the panel: the tab strip shows the live
  // count, so the figure has to exist whether or not that tab is the open one.
  const backgroundClients = useGatewayClients();
  const healthIssues = useMemo(
    () =>
      Object.fromEntries(
        (providerHealth?.issues ?? []).map((issue) => [issue.profileId, issue]),
      ) as Record<string, ProviderAccountIssue>,
    [providerHealth?.issues],
  );
  const stripTabCount = tabs.length + 1; // the providers, plus background services
  const tabStripWidth =
    stripTabCount * STATUS_TAB_WIDTH_PX +
    Math.max(0, stripTabCount - 1) * STATUS_TAB_GAP_PX;
  const statusPanelWidth = Math.max(
    STATUS_PANEL_MIN_WIDTH_PX,
    tabStripWidth + STATUS_PANEL_HORIZONTAL_CHROME_PX,
  );
  const activeTab =
    selectedTab
    && (selectedTab === BACKGROUND_STATUS_TAB_VALUE
      || tabs.some((tab) => tab.value === selectedTab))
      ? selectedTab
      : (tabs[0]?.value ?? BACKGROUND_STATUS_TAB_VALUE);
  const alertStates = useMemo<ProviderAlertStates>(
    () =>
      Object.fromEntries(
        chips.map((chip) => [
          chip.key,
          headerChipAlertStateKey(
            chip,
            cooldownForChip(cooldowns, chip.profileId),
            chip.profileId ? (healthIssues[chip.profileId] ?? null) : null,
          ),
        ]),
      ),
    [chips, cooldowns, healthIssues],
  );
  const { alertCount, mutedAlertCount, activeAlertKeys } = useMemo(() => {
    let active = 0;
    let muted = 0;
    const nextActiveAlertKeys: string[] = [];
    for (const chip of chips) {
      const stateKey = alertStates[chip.key] ?? null;
      if (!stateKey) continue;
      if (isProviderAlertMuted(alertMutes, chip.key, stateKey)) muted += 1;
      else {
        active += 1;
        nextActiveAlertKeys.push(JSON.stringify([chip.key, stateKey]));
      }
    }
    return {
      alertCount: active,
      mutedAlertCount: muted,
      activeAlertKeys: nextActiveAlertKeys,
    };
  }, [alertMutes, alertStates, chips]);
  const hasProviderAlert = alertCount > 0;
  const providerAlertsReady = providerData !== null && accounts !== null;
  const {
    acknowledge: acknowledgeProviderAlerts,
    shouldAnimate: shouldAnimateProviderAlert,
  } = useAlertAttention(activeAlertKeys, { ready: providerAlertsReady, selected: open });
  const anyCooldown = chips.some((chip) => cooldownForChip(cooldowns, chip.profileId));
  const detailsChip = detailsChipKey
    ? (chips.find((chip) => chip.key === detailsChipKey) ?? null)
    : null;

  useEffect(() => {
    if (!open) return;
    setNowTick(Date.now());
    const id = setInterval(() => setNowTick(Date.now()), anyCooldown ? 1000 : 30_000);
    return () => clearInterval(id);
  }, [open, anyCooldown]);

  useEffect(() => {
    setAlertMutes((current) =>
      reconcileProviderAlertMutes(current, alertStates, providerAlertsReady),
    );
  }, [alertStates, providerAlertsReady]);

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

  const selectStatusTab = useCallback((value: string) => {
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
  const refreshLocalProviderStatus = useCallback(() => {
    refetchCooldowns();
    refetchProviderHealth();
  }, [refetchCooldowns, refetchProviderHealth]);
  // The footer's refresh is the panel's, not one tab's: usage is the slow read
  // an operator is usually waiting on, and cooldowns/health are cheap local
  // reads that would otherwise stay as stale as whenever the panel opened.
  const refreshProviderPanel = useCallback(() => {
    refetchProviderUsage();
    refreshLocalProviderStatus();
  }, [refetchProviderUsage, refreshLocalProviderStatus]);
  const activeChip = tabs.find((tab) => tab.value === activeTab)?.chip ?? null;
  const panelFreshness = headerStatusFreshness(activeChip, providerData?.updatedAt, nowTick);
  // Spin for the runtime's own in-flight read as well as ours, so the icon
  // tells the truth whoever asked.
  const refreshInFlight = usageRefreshing || Boolean(activeChip?.provider?.refreshing);
  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) return;
    refreshLocalProviderStatus();
    const firstDegradedTab = firstDegradedProviderTabValue(tabs, alertStates);
    if (firstDegradedTab) selectStatusTab(firstDegradedTab);
    acknowledgeProviderAlerts();
    setAlertMutes((current) => withProviderAlertsSeen(current, alertStates));
  }, [acknowledgeProviderAlerts, alertStates, refreshLocalProviderStatus, selectStatusTab, tabs]);

  return (
    <>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={`group relative flex h-10 w-10 items-center justify-center rounded-xl transition-all ${
              hasProviderAlert
                ? `${shouldAnimateProviderAlert ? "alert-bell-flash " : ""}border border-destructive bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90`
                : "topbar-frost"
            } data-[state=open]:border-[hsl(var(--card-foreground))] data-[state=open]:bg-[hsl(var(--card-foreground))] data-[state=open]:text-[hsl(var(--card))]`}
            aria-label={
              hasProviderAlert
                ? `Provider status (${alertCount} alert${alertCount === 1 ? "" : "s"})`
                : mutedAlertCount > 0
                  ? `Provider status (${mutedAlertCount} alert${mutedAlertCount === 1 ? "" : "s"} muted)`
                : "Provider status"
            }
            title={
              hasProviderAlert
                ? "Provider alert: open status"
                : mutedAlertCount > 0
                  ? "Provider alerts muted: open status"
                  : "Provider status"
            }
          >
            {/* The shake animates a wrapper span, not the svg: Chrome cannot
                run transform animations on SVG elements on the compositor, so
                animating the icon directly ticked style + commit on the main
                thread for as long as the alert stayed unacknowledged. */}
            <span
              className={`inline-flex ${
                hasProviderAlert && shouldAnimateProviderAlert ? "alert-bell-icon-flash" : ""
              }`}
            >
              <Activity
                className={`h-5 w-5 group-data-[state=open]:text-[hsl(var(--card))] ${
                  hasProviderAlert ? "text-destructive-foreground" : ""
                }`}
              />
            </span>
            <HeaderSelectedCaret />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          sideOffset={HEADER_POPOVER_SIDE_OFFSET}
          {...HEADER_POPOVER_MARKER}
          style={{ width: `min(${statusPanelWidth}px, calc(100vw - 2rem))` }}
          className="z-[600] flex max-h-[calc(100vh-5rem)] w-auto max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-t-none p-0"
        >
          <Tabs value={activeTab} onValueChange={setSelectedTab} className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 border-b border-border px-3 pt-3 pb-2.5">
              <div className="flex items-end gap-1">
                {(tabScroll.canScrollLeft || tabScroll.canScrollRight) && (
                  <button
                    type="button"
                    onClick={() => scrollTabs(-1)}
                    disabled={!tabScroll.canScrollLeft}
                    className="mb-4 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-25"
                    aria-label="Scroll status tabs left"
                    title="Scroll tabs left"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                )}
                <TabsList
                  ref={tabsListRef}
                  onScroll={updateTabScroll}
                  className="min-w-0 flex-1 items-end justify-start"
                  aria-label="Provider status"
                >
                  {tabs.map((tab) => {
                    const tabAlertState = alertStates[tab.chip.key] ?? null;
                    const tabMuteMode = getProviderAlertMuteMode(
                      alertMutes,
                      tab.chip.key,
                      tabAlertState,
                    );
                    const tabMuted = tabMuteMode !== "none";
                    return (
                      <div
                        key={tab.value}
                        role="presentation"
                        className="flex shrink-0 flex-col items-center gap-0.5"
                      >
                        <div className="flex h-7 items-center justify-center">
                          <ProviderAlertMuteControl
                            providerName={tab.title}
                            alertStateKey={tabAlertState}
                            muteMode={tabMuteMode}
                            onMuteForever={() => {
                              setAlertMutes((current) =>
                                withProviderAlertMuteForever(current, tab.chip.key),
                              );
                            }}
                            onUnmute={() => {
                              setAlertMutes((current) => {
                                const unmuted = withoutProviderAlertMute(current, tab.chip.key);
                                return tabAlertState
                                  ? withProviderAlertMute(unmuted, tab.chip.key, tabAlertState)
                                  : unmuted;
                              });
                            }}
                          />
                        </div>
                        <TabsTrigger
                          value={tab.value}
                          data-status-tab-value={tab.value}
                          aria-label={`${tab.title}, ${formatHeaderChipValue(tab.chip)}${
                            tabMuteMode === "forever"
                              ? ", alerts muted"
                              : tabMuteMode === "state"
                                ? ", alert seen"
                                : ""
                          }`}
                          title={tab.title}
                          className={providerStatusTabClassName(tabAlertState !== null)}
                        >
                          <ProviderStatusTabLabel tab={tab} showName={false} />
                          {!tabMuted && tabAlertState ? (
                            <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-red-700 dark:bg-red-400" aria-label="Alert" />
                          ) : null}
                        </TabsTrigger>
                        <div className="flex h-3.5 items-center justify-center" aria-hidden>
                          <ChevronDown
                            className={`h-3.5 w-3.5 transition-opacity ${
                              activeTab === tab.value
                                ? `${tabAlertState ? "text-red-700 dark:text-red-400" : "text-primary"} opacity-100`
                                : "opacity-0"
                            }`}
                          />
                        </div>
                      </div>
                    );
                  })}
                  <div
                    role="presentation"
                    className="flex shrink-0 flex-col items-center gap-0.5"
                  >
                    {/* No mute control, so an empty row keeps this tab's glyph
                        on the same line as the providers' rather than riding
                        up where their mute buttons sit. */}
                    <div className="h-7" aria-hidden />
                    <TabsTrigger
                      value={BACKGROUND_STATUS_TAB_VALUE}
                      data-status-tab-value={BACKGROUND_STATUS_TAB_VALUE}
                      aria-label="Background services"
                      title="Background services"
                      className={providerStatusTabClassName(false)}
                    >
                      <PassthroughTabLabel clients={backgroundClients} />
                    </TabsTrigger>
                    <div className="flex h-3.5 items-center justify-center" aria-hidden>
                      <ChevronDown
                        className={`h-3.5 w-3.5 transition-opacity ${
                          activeTab === BACKGROUND_STATUS_TAB_VALUE
                            ? "text-primary opacity-100"
                            : "opacity-0"
                        }`}
                      />
                    </div>
                  </div>
                </TabsList>
                {(tabScroll.canScrollLeft || tabScroll.canScrollRight) && (
                  <button
                    type="button"
                    onClick={() => scrollTabs(1)}
                    disabled={!tabScroll.canScrollRight}
                    className="mb-4 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-25"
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
                        className="mb-4 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        aria-label="Show hidden status tabs"
                        title="More status tabs"
                      >
                        <MoreVertical className="h-4 w-4" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="z-[650] min-w-44">
                      {hiddenTabs.map((tab) => {
                        const tabAlertState = alertStates[tab.chip.key] ?? null;
                        const tabMuteMode = getProviderAlertMuteMode(
                          alertMutes,
                          tab.chip.key,
                          tabAlertState,
                        );
                        const tabMuted = tabMuteMode !== "none";
                        return (
                          <DropdownMenuItem
                            key={tab.value}
                            onSelect={() => selectStatusTab(tab.value)}
                            className="min-h-11 gap-3"
                          >
                            <ProviderStatusTabLabel tab={tab} align="start" />
                            <span className="ml-auto inline-flex items-center gap-2">
                              {!tabMuted && tabAlertState && (
                                <span className="h-1.5 w-1.5 rounded-full bg-destructive" aria-label="Alert" />
                              )}
                              {tabMuteMode === "forever" ? (
                                <VolumeX className="h-3.5 w-3.5 text-muted-foreground" aria-label="Alerts muted" />
                              ) : (
                                <Volume2
                                  className="h-3.5 w-3.5 text-muted-foreground/60"
                                  aria-label={tabMuteMode === "state" ? "Alert seen" : "Alerts unmuted"}
                                />
                              )}
                            </span>
                          </DropdownMenuItem>
                        );
                      })}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {tabs.map((tab) => (
                <TabsContent key={tab.value} value={tab.value} className="mt-0">
                  <ProviderStatusTab
                    chip={tab.chip}
                    cooled={cooldownForChip(cooldowns, tab.chip.profileId)}
                    healthIssue={
                      tab.chip.profileId ? (healthIssues[tab.chip.profileId] ?? null) : null
                    }
                    alertStateKey={alertStates[tab.chip.key] ?? null}
                    nowTick={nowTick}
                    onClose={() => setOpen(false)}
                    onOpenDetails={() => {
                      setOpen(false);
                      setDetailsChipKey(tab.chip.key);
                    }}
                    onStatusRefresh={refreshLocalProviderStatus}
                  />
                </TabsContent>
              ))}
              <TabsContent value={BACKGROUND_STATUS_TAB_VALUE} className="mt-0">
                <PassthroughIndicatorView
                  clients={backgroundClients}
                  onOpenFold={() => {
                    setOpen(false);
                    navigate("/admin/fold");
                  }}
                />
              </TabsContent>
            </div>
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-3 py-1.5">
              <div className="flex min-w-0 items-center gap-1">
                {panelFreshness ? (
                  <span className="truncate text-xs text-muted-foreground">{panelFreshness}</span>
                ) : null}
                <button
                  type="button"
                  onClick={refreshProviderPanel}
                  aria-busy={refreshInFlight}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  aria-label="Refresh provider status"
                  title="Refresh now"
                >
                  <RefreshCw className={`h-4 w-4 ${refreshInFlight ? "animate-spin" : ""}`} />
                </button>
              </div>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  navigate("/admin/providers");
                }}
                className="shrink-0 rounded-md px-2 py-1 text-sm font-medium text-primary transition-colors hover:bg-accent"
              >
                Manage providers →
              </button>
            </div>
          </Tabs>
        </PopoverContent>
      </Popover>

      {detailsChip?.account &&
        (detailsChip.account.customName || detailsChip.account.email || detailsChip.account.planLabel) && (
        <ProviderDetailModal
          open={Boolean(detailsChipKey)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setDetailsChipKey(null);
          }}
          providerId={detailsChip.account.provider}
          profileId={detailsChip.account.profileId}
          account={detailsChip.account}
          title={providerPanelLabel(detailsChip.provider?.displayName ?? detailsChip.family)}
          planTier={planTierLabel(detailsChip.account)}
        />
      )}
    </>
  );
}

/**
 * The one freshness line for the whole status panel, shown in its footer beside
 * the refresh control instead of repeated under every tab's meters.
 *
 * The active provider's own reading wins, because it carries the retry schedule
 * ("Updated 5m ago · retrying in 2m") -- the part an operator staring at a stale
 * meter actually needs. Indicators with no usage snapshot of their own (Ollama,
 * Grok, background services) fall back to when the usage sweep last ran, which
 * is the only reading that exists for them.
 *
 * Deliberately blind to whether a refresh is in flight. Letting it through
 * swapped the label to "... · refreshing" and back inside a few hundred
 * milliseconds, and since the string changes width the whole row twitched --
 * an operator pressing refresh read it as a blink. The spinning icon beside it
 * already says a request is out, and it says so without moving anything.
 */
export function headerStatusFreshness(
  chip: HeaderChip | null,
  fallbackUpdatedAt: number | undefined,
  now: number,
): string | null {
  const provider = chip?.provider;
  if (provider) {
    return formatProviderUsageFreshness(
      provider.refreshing ? { ...provider, refreshing: false } : provider,
      fallbackUpdatedAt,
      now,
    );
  }
  return fallbackUpdatedAt !== undefined && Number.isFinite(fallbackUpdatedAt)
    ? `Updated ${formatDurationSpan(now - fallbackUpdatedAt, "elapsed")} ago`
    : null;
}

function ProviderUsagePanel({ provider }: { provider: ProviderUsageSnapshot }) {
  const actionableIssue = providerUsageAccountIssue(provider);
  const legacyError = provider.refreshIssue ? null : provider.error;

  if (
    provider.windows.length === 0 &&
    !provider.balance &&
    (provider.refreshIssue || actionableIssue || legacyError)
  ) {
    return (
      <div className="space-y-1 px-3 py-3">
        <p className="text-xs text-muted-foreground">
          {actionableIssue?.message ??
            provider.refreshIssue?.issue?.message ??
            provider.refreshIssue?.message ??
            legacyError ??
            "Usage information is temporarily unavailable."}
        </p>
      </div>
    );
  }

  // Never render an empty box. With no windows and no balance there is nothing
  // else in this tab, and the freshness line that used to fill that gap now
  // reads once in the panel footer.
  if (provider.windows.length === 0 && !provider.balance) {
    const everRead = provider.lastSuccessAt !== undefined || provider.observedAt !== undefined;
    return (
      <div className="px-3 py-3">
        <p className="text-xs text-muted-foreground">
          {everRead
            ? "No usage limits reported for this account."
            : "Waiting for the first usage reading."}
        </p>
      </div>
    );
  }

  return (
    <div className="px-3 py-3 space-y-3">
      {provider.windows.map((w, i) => (
        <UsageBar key={`${w.label}-${i}`} label={w.label} percent={w.usedPercent} resetAt={w.resetAt} />
      ))}
      <ExtraUsageRow snapshot={provider} />
      {provider.balance ? (
        <div
          className={`${provider.windows.length > 0 ? "border-t border-border pt-2" : ""} flex items-center justify-between gap-3`}
        >
          <span className="text-xs font-medium text-foreground">{provider.balance.label}</span>
          <span className="text-xs tabular-nums font-semibold text-foreground">
            {formatProviderUsageBalance(provider.balance)}
          </span>
        </div>
      ) : null}
    </div>
  );
}


/**
 * The app shell, or none of it.
 *
 * `?presentation=compact` on a chat route asks for the chat alone -- a native
 * Easy Rider window or the extension's side panel brings its own chrome
 * (ui/src/lib/presentation.ts). The choice is made by rendering a different
 * component rather than by gating the shell from inside it, so every hook in
 * AppShellLayout stays unconditional and none of its polling runs in a window
 * that shows no topbar.
 */
export default function Layout() {
  const { compact } = usePresentation();
  // The model news sits here, beside every page, so a catalogue revision that
  // arrives while the app is open shows on the next page opened, not only on
  // the home page.
  return (
    <>
      {compact ? <CompactLayout /> : <AppShellLayout />}
      <ModelNewsModal />
    </>
  );
}

function AppShellLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const haptic = useHaptic();
  // Keyed on the history entry, not the path: a chat-to-chat move that lands
  // on the path already shown (the helpers map's own node, a sidebar row for
  // the open chat) still commits a navigation, and the transcript hidden by
  // the pending flag must come back (operator, 2026-09-16: blank page until
  // a reload after navigating from the map).
  useLayoutEffect(() => {
    finishSidebarNavigation();
  }, [location.key]);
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
  const voiceSessionActive = useAnyVoiceSessionActive();
  const hideBottomBar =
    offlineReadingMode || mobilePreviewActive || (isMobile && (keyboardOpen || voiceSessionActive));
  const [mobileSidebarRouteKey, setMobileSidebarRouteKey] = useState<string | null>(null);
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null);
  // Tie the drawer to the route where it was opened. Navigation closes it in
  // the same render, including browser history and chat-list shortcuts that
  // call navigate() directly.
  const mobileSidebarOpen = mobileSidebarRouteKey === location.key;
  if (
    mobileSidebarRouteKey !== null
    && (mobileSidebarRouteKey !== location.key || !isMobile || offlineReadingMode)
  ) {
    setMobileSidebarRouteKey(null);
  }
  const setMobileSidebarOpen = useCallback((open: boolean) => {
    setMobileSidebarRouteKey(open ? location.key : null);
  }, [location.key]);

  const agents = useAgentList();
  const {
    enabled: projectsEnabled,
    ready: projectScopeReady,
    allProjects,
  } = useProject();
  const searchAllProjects = !projectsEnabled || allProjects;
  useJobHealthCheck();
  const jobsApi = useJobsApi();
  const agentIds = useMemo(() => agents.map((a) => a.id), [agents]);
  const { stats } = useHeaderStats(agentIds);
  const usageSubtitle = usePageSubtitle("/admin/usage");
  const routeSubtitle = usePageSubtitle(location.pathname);
  const vaultItemSubtitle = usePageSubtitle(location.pathname.replace(/\/(requests|activity)$/, ""));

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
    "/admin/skills": { title: "Skills" },
    "/admin/usage": { title: "Usage", subtitle: usageSubtitle },
  };

  const { settings: siteSettings } = useSiteSettings();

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

  const topbarBg = siteSettings.topbarColor || "hsl(var(--brand-950))";
  // In Admin the header is the ordinary page surface -- white in light mode --
  // rather than the branded navy gradient. The dark full-height menu beside it
  // is the coloured element; a dark bar on top of it as well read as two
  // competing chrome surfaces.
  const adminTopbarBackground = "hsl(var(--card))";
  // The primary topbar colour follows the operator's persisted sidebar width,
  // then fades into the accent over the same 296px span as the original design.
  // This keeps the topbar's visual split aligned with the draggable sidebar seam.
  // On a phone the header is one plain colour, its left-hand colour, so the
  // status-bar strip and the app root above it read as one surface with it
  // (#873); the gradient is a desktop design.
  const topbarGradient = `linear-gradient(to right, ${topbarBg} 0px, ${topbarBg} var(--sidebar-user-width), hsl(var(--brand-icon)) calc(var(--sidebar-user-width) + 296px))`;
  const topbarBackground = isMobile ? "none" : topbarGradient;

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

  // `--topbar-icon-color`: operator's manual pick wins; otherwise the
  // auto triplet above. We always set the var (instead of removing it
  // when there's no override) so `.topbar-frost` doesn't fall through
  // to `--foreground` — that's the LEFT-side contrast and picks the
  // wrong side of the gradient for these buttons. On a phone there is no
  // gradient: the buttons sit on the topbar colour itself, so they take its
  // contrast (white on the navy default).
  const topbarIconAutoTriplet = isMobile ? (topbarIsDark ? "0 0% 100%" : "232 21% 6%") : frostIconAutoTriplet;
  useEffect(() => {
    const triplet = colorToHslTriplet(siteSettings.topbarIconColor) ?? topbarIconAutoTriplet;
    const root = document.documentElement;
    root.style.setProperty("--topbar-icon-color", triplet);
    return () => { root.style.removeProperty("--topbar-icon-color"); };
  }, [siteSettings.topbarIconColor, topbarIconAutoTriplet]);
  const isChatRoute = location.pathname === "/" || location.pathname.startsWith("/chat/");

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
    ? { title: "Job Detail", subtitle: routeSubtitle }
    : location.pathname.startsWith("/workspaces/")
    ? { title: "Workspace", subtitle: routeSubtitle }
    : location.pathname.startsWith("/chat/")
    ? { title: "Chat" }
    : location.pathname === "/search"
    ? { title: searchTitle }
    : location.pathname.startsWith("/cron/")
    ? { title: "Scheduled Jobs", subtitle: "Run history" }
    : location.pathname.startsWith("/manage/active-agents/by-project/")
    ? pageInfo["/manage/active-agents/by-project"]
    : location.pathname.startsWith("/admin/vault/") &&
        !["/admin/vault/items", "/admin/vault/requests", "/admin/vault/activity"].includes(location.pathname)
    ? { title: "Vault item", subtitle: vaultItemSubtitle ?? "Metadata and access grants" }
    : dynamicInfo[location.pathname] ?? pageInfo[location.pathname] ?? { title: "Page" };

  const showJobsBackButton = location.pathname.startsWith("/jobs/");
  const showAgentsBackButton = location.pathname.startsWith("/agents/");
  const showWorkspacesBackButton = location.pathname.startsWith("/workspaces/");

  // Contextual search -- placeholder depends on current page
  const isOnSearch = location.pathname === "/search";
  // Admin replaces the whole sidebar. The two menus are mutually exclusive, so
  // there is never a chat list and an Admin menu on screen together.
  const { resolvedTheme } = useTheme();
  const isAdminSurface = isAdminPath(location.pathname);
  // The Admin bar follows the app theme rather than the operator's brand
  // colour, so its contrast class comes from the theme, not the luminance
  // heuristic that reads `topbarColor`.
  const adminTopbarIsDark = isAdminSurface ? resolvedTheme === "dark" : null;
  const { devMode } = useDevMode();
  const { developmentMode } = useDevelopmentMode();
  const { enabled: promptCaptureEnabled } = usePromptCaptureEnabled();
  // In Admin the box searches the MENU, not the content indexes: the operator
  // is looking for a page, and the menu is what knows every page.
  const [adminQuery, setAdminQuery] = useState("");
  const adminResults = useMemo(
    () => (isAdminSurface
      ? searchAdminPages(adminQuery, {
          projects: true,
          concreteProject: true,
          advanced: devMode,
          development: DEVELOPMENT_ENABLED && developmentMode,
          promptCapture: promptCaptureEnabled,
        })
      : []),
    [adminQuery, devMode, developmentMode, isAdminSurface, promptCaptureEnabled],
  );
  useEffect(() => {
    if (!isAdminSurface) setAdminQuery("");
  }, [isAdminSurface]);

  // Tracks the operator's dragged width live, and narrows to the icon rail when
  // the menu is collapsed so the page reclaims the column.
  const { width: adminSidebarWidth, collapsed: adminSidebarCollapsed } = useAdminSidebar();
  const adminRailOffsetPx = isAdminSurface && !isMobile && !offlineReadingMode
    ? (adminSidebarCollapsed ? ADMIN_SIDEBAR_RAIL_WIDTH : adminSidebarWidth)
    : 0;
  const path = location.pathname;

  // ── Main-content-centred search overflow guard ───────────────────────
  // The search pill sits in the header but follows the centre of <main>, not
  // the viewport. Measure the live main bounds so sidebar resizing/collapse
  // and site-assist squeeze stay aligned, then cap the pill to the clear space
  // between the left and right header clusters.
  const SEARCH_MIN_PX = 180;
  const SEARCH_MAX_PX = 384; // matches the pill's max-w-sm cap
  const topbarHeaderRef = useRef<HTMLElement>(null);
  const topbarLeftRef = useRef<HTMLDivElement>(null);
  const topbarRightRef = useRef<HTMLDivElement>(null);
  const mainContentRef = useRef<HTMLElement>(null);
  const [searchSlotPx, setSearchSlotPx] = useState<number | null>(null);
  const [searchCenterPx, setSearchCenterPx] = useState<number | null>(null);
  useLayoutEffect(() => {
    const header = topbarHeaderRef.current;
    const left = topbarLeftRef.current;
    const right = topbarRightRef.current;
    const main = mainContentRef.current;
    if (!header || !left || !right || !main) return;
    const measure = () => {
      const h = header.getBoundingClientRect();
      const m = main.getBoundingClientRect();
      if (h.width === 0 || m.width === 0) return;
      const leftEdge = left.getBoundingClientRect().right - h.left;
      const rightEdge = right.getBoundingClientRect().left - h.left;
      const center = Math.round(m.left - h.left + m.width / 2);
      const GAP = 16; // breathing room between the pill and each cluster
      const available = Math.max(
        0,
        Math.floor(2 * Math.min(center - leftEdge - GAP, rightEdge - center - GAP)),
      );
      setSearchCenterPx((prev) => (
        prev !== null && Math.abs(prev - center) < 2 ? prev : center
      ));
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
    ro.observe(main);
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
  // isJobList covers every routed view of the job list (/jobs/view/<slug>) as
  // well as the bare landing path. Matching only "/jobs" would have dropped
  // header search the moment the views became real routes.
  const isJobList = path === "/jobs" || path.startsWith("/jobs/view");
  const isFilterablePage = isHeaderFilterablePath(path);

  const searchScopePlaceholders: Record<string, string> = {
    agents: "Search agents...",
    jobs: "Search jobs...",
    sessions: "Search chats...",
    messages: "Search messages...",
    files: "Search files...",
  };
  const searchPlaceholder = isOnSearch
    ? (searchScopePlaceholders[searchScope] ?? "Search everything...")
    : headerSearchPage(path)?.placeholder
      ?? (path === "/admin/usage"
        ? "Search usage..."
        : path === "/"
          ? "Search chats..."
          : "Search...");

  // Shared header search context -- pages read this for live filtering
  const headerSearch = useHeaderSearch();
  const mobileAssistTabsVisible = useMobileAssistTabsVisible();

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
    const wasFilterable = isHeaderFilterablePath(prevPath);
    // Switching tabs within one list is not leaving it, so the query stays.
    if (wasFilterable && headerSearchGroup(prevPath) !== headerSearchGroup(path)) {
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
  } = useSiteAssist();
  // No transition on the assist column. Animating the shell's margin moved the
  // whole app away from a panel fixed to the right edge, which read as the
  // panel sliding out -- and it played while the panel was still empty. The
  // panel goes up in place; only its contents are deferred, by Thread.
  const assistTransitionCls = "";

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
        // --app-shell-top is the status-bar inset in the installed app, where
        // #root holds that padding (index.css, #873), and 0 elsewhere.
        height: "calc(100dvh - var(--debug-panel-h, 0px) - var(--app-shell-top, 0px))",
        marginTop: "var(--debug-panel-h, 0px)",
        // Site-assist push: the whole shell (topbar included) shifts left
        // so the panel gets a full-height column.
        marginRight: assistShellOffsetPx ? `${assistShellOffsetPx}px` : undefined,
        // Admin's menu is fixed and full-height, so the shell (header included)
        // starts to the right of it. Desktop only -- on a phone the menu is the
        // drawer, which overlays instead.
        paddingLeft: adminRailOffsetPx ? `${adminRailOffsetPx}px` : undefined,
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
       * Figma: the topbar spans the full viewport width with the project
       * selector on the far left, centered pill search, and the right
       * cluster (notes / inbox / task chip / usage). The sidebar lives
       * BELOW the topbar (top:92px in Figma's Frame 38), so we structure
       * the layout as column [header | row [sidebar | main]] rather than
       * the older row [sidebar | column [header | main]].
       */}
      {/* Safe-mode warning sits ABOVE the topbar: it gates background work
       * platform-wide, so it outranks branding and must be the first thing
       * an operator sees on any page. */}
      <SafeModeBanner />
      {!isMobile && !offlineReadingMode && isAdminSurface ? <AdminSidebar /> : null}
      {/* The strip under an installed phone app's status bar continues the
       * header's own background (#873), also while the full-screen preview has
       * slid the header up under it. Admin has no branded header and keeps the
       * navy strip `html` paints. */}
      {isAdminSurface ? null : <StatusBarFill background={topbarBackground} color={topbarBg} />}
      {/*
       * Topbar background color is operator-configurable via
       * Settings → Branding → Topbar color. When unset, falls back to
       * the default `hsl(var(--brand-950))` navy so the design stays
       * the same out-of-the-box. We compute a relative luminance for
       * the chosen color and toggle the `topbar-dark` / `topbar-light`
       * class — that swaps the CSS variables driving icon + text
       * contrast (defined in index.css) so header controls remain readable.
       */}
      {isAdminSurface ? null : (
      <header
        ref={topbarHeaderRef}
        // On mobile, while the fullscreen Preview tab is active, the topbar
        // slides up out of view: animating margin-top to minus its own height
        // moves it off-screen AND reclaims its space in a single transition, so
        // the content fills in behind it. A back-out easing gives a small
        // overshoot "bounce" when Chat reveals it again (invisible on the way
        // out). The bottom tab bar slides down at the same time.
        className={`${adminTopbarIsDark ?? topbarIsDark ? "topbar-dark" : "topbar-light"}${isAdminSurface ? " topbar-admin" : ""} group/header peer/header relative h-[var(--topbar-height)] shrink-0 border-b border-border shadow-sm flex items-center px-4 md:px-6 gap-3 md:gap-4 z-30 transition-[margin-top] duration-300 [transition-timing-function:cubic-bezier(0.34,1.56,0.64,1)]${mobilePreviewActive ? " mt-[calc(var(--topbar-height)*-1)]" : ""}`}
        // A plain background-color under the gradient (none on a phone).
        style={
          isAdminSurface
            ? { background: adminTopbarBackground }
            : { backgroundColor: topbarBg, backgroundImage: topbarBackground }
        }
      >
        {offlineReadingMode ? null : (
          <div className="flex h-full min-w-0 -translate-x-1 shrink items-center md:w-[calc(var(--sidebar-user-width)_-_2.5rem)] md:-translate-x-3 md:shrink-0">
            <button
              ref={mobileMenuButtonRef}
              type="button"
              onClick={() => {
                haptic("light");
                setMobileSidebarOpen(true);
              }}
              aria-label="Menu"
              aria-haspopup="dialog"
              aria-expanded={mobileSidebarOpen}
              aria-controls="mobile-navigation-drawer"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-[hsl(var(--topbar-icon-color))] transition-colors hover:bg-[hsl(var(--topbar-icon-color)/0.1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--topbar-icon-color))] md:hidden"
            >
              <MoreVertical className="h-5 w-5" aria-hidden="true" />
            </button>
            {isAdminSurface ? null : <ProjectSelector showDashboardButton={!isMobile} />}
          </div>
        )}
        <div ref={topbarLeftRef} className="flex min-w-0 items-center gap-2">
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
              {isOnSearch ? (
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
                  space the logo wants. Chat title controls live on the chat
                  surface itself; detail-page back buttons remain above.
                */}
            </div>
          </div>
          {/* The search stays in the header while following the measured centre
              of the main content column. Its width remains collision-capped. */}
          <div
            className={`absolute -translate-x-1/2 max-w-sm pointer-events-none transition-[left,width] duration-200 ease-out ${searchSlotPx === null ? "w-full" : ""} ${searchCollapsed ? "hidden" : ""}`}
            style={{
              left: searchCenterPx ?? "50%",
              width: searchSlotPx === null
                ? undefined
                : Math.min(SEARCH_MAX_PX, Math.max(SEARCH_MIN_PX, searchSlotPx)),
            }}
          >
            <div className="pointer-events-auto mx-auto">
              {/* Full input on lg+, hidden below */}
              <div className={`hidden lg:block relative rounded-xl ${isOnSearch ? "search-border-glow" : ""}`}>
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[hsl(var(--topbar-icon-color))] z-[2]" />
                <input
                  type="text"
                  value={isAdminSurface ? adminQuery : isSearchActive ? headerQuery : ""}
                  onChange={(e) => (isAdminSurface
                    ? setAdminQuery(e.target.value)
                    : handleHeaderSearchChange(e.target.value))}
                  onFocus={() => {
                    if (isAdminSurface || isSearchActive) return;
                    navigate(isChatRoute ? "/search?scope=sessions" : "/search");
                  }}
                  placeholder={isAdminSurface ? "Search admin…" : searchPlaceholder}
                  className={`relative z-[1] w-full h-10 rounded-xl pl-9 pr-9 text-sm text-[hsl(var(--topbar-icon-color))] placeholder:text-[hsl(var(--topbar-icon-color)/0.6)] outline-none ${isOnSearch ? "bg-transparent cursor-text" : isAdminSurface || isFilterablePage ? "topbar-frost cursor-text" : "topbar-frost cursor-pointer"}`}
                  readOnly={!isAdminSurface && !isSearchActive}
                />
                {!isAdminSurface && (
                  <button
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[hsl(var(--topbar-icon-color))] hover:opacity-80 transition-opacity z-[2]"
                    title="Search everything"
                    onClick={() => navigate("/search")}
                  >
                    <SlidersHorizontal className="w-4 h-4" />
                  </button>
                )}
                {isAdminSurface && adminResults.length > 0 && (
                  <ul
                    className="absolute left-0 right-0 top-full z-[60] mt-1 overflow-hidden rounded-xl border border-border bg-popover py-1 shadow-md"
                    role="listbox"
                    aria-label="Admin pages"
                  >
                    {adminResults.map((result) => (
                      <li key={result.key}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={false}
                          onClick={() => { setAdminQuery(""); navigate(result.to); }}
                          className="block w-full px-3 py-2 text-left transition-colors hover:bg-accent"
                        >
                          <span className="block text-sm text-popover-foreground">
                            {result.label}
                            {result.group ? (
                              <span className="text-muted-foreground"> · {result.group}</span>
                            ) : null}
                          </span>
                          {result.description ? (
                            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                              {result.description}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
          <div className="flex-1" />
          {/* Right cluster wrapped so the overflow guard can measure its
              extent; the inner gap mirrors the header's own. */}
          <div ref={topbarRightRef} className="flex items-center gap-1.5 md:gap-4 shrink-0 self-stretch">
          <button
            onClick={() => navigate("/search")}
            title="Search"
            aria-label="Search"
            className={`${searchCollapsed ? "" : "lg:hidden"} flex items-center justify-center w-8 h-8 rounded-lg hover:bg-accent transition-colors text-[hsl(var(--topbar-icon-color))] hover:opacity-80 ${isOnSearch ? "hidden" : ""}`}
          >
            <Search className="w-4 h-4" />
          </button>
          <div className="hidden md:block">
            <NotesButton />
          </div>
          <OperatorInbox />
          {/* Provider status and resource activity stay available as separate
              compact header controls. */}
          <div className="flex items-center gap-1.5 md:gap-4 text-sm">
            <HeaderStatusIndicator />
            <SystemResourcesChip
              activeJobs={stats.runsActive}
              scheduledTasks={stats.scheduledTasksEnabled}
            />
          </div>
          </div>
        </header>
      )}
        <HeaderMenuScrim />
        {/* Bottom row: sidebar (left) + main content (right). On phones the
            same sidebar opens from the topbar's vertical Menu button. */}
        <div className="flex flex-1 min-h-0 overflow-hidden">
          {!isMobile && !offlineReadingMode && !isAdminSurface ? <Sidebar /> : null}
          <div className="flex-1 flex flex-col min-w-0 relative">
        {isOnSearch && (
          // Tabs are ResponsiveTab, so this strip reads and measures like
          // every other sub-tab strip on the site (Jobs, Agents). The layout
          // stays this page's own: tabs centred, filter pinned right. The
          // shared ResponsiveTabHeader left-aligns its tabs, which is why the
          // strip is assembled here rather than reusing it wholesale. No
          // vertical padding of its own -- ResponsiveTab brings that, and
          // doubling it is what made the bar too tall.
          <div
            role="navigation"
            aria-label="Search scope"
            className="shrink-0 border-b border-border bg-card z-20 overflow-x-auto scrollbar-none"
          >
            {/* The agent filter used to sit inline after the tabs, so its
                width (which changes with the selected agent's name, and
                whether it's shown at all) shifted the whole centred tab
                group sideways. From the tablet breakpoint up it's pinned to
                the right instead -- on the same reading measure the results
                below use (max-w-3xl + the same px-6) so its right edge lines
                up with theirs -- leaving the tabs centred no matter what the
                filter is doing. Below that breakpoint there isn't room to pin
                it without overlapping the tabs, so it stays inline and the
                row scrolls horizontally instead. */}
            <div className="relative max-w-3xl mx-auto flex items-stretch justify-center px-6">
              <div className="flex items-stretch shrink-0">
                {(
                  [
                    { key: "", label: "All" },
                    { key: "sessions", label: "Chats" },
                    { key: "jobs", label: "Jobs" },
                    { key: "files", label: "Files" },
                  ] as const
                ).map((s) => {
                  const isActive = searchScope === s.key;
                  return (
                    <ResponsiveTab
                      key={s.key}
                      active={isActive}
                      onClick={() => {
                        const next = new URLSearchParams(location.search);
                        if (s.key) next.set("scope", s.key); else next.delete("scope");
                        navigate(`/search?${next.toString()}`, { replace: true });
                      }}
                    >
                      {s.label}
                    </ResponsiveTab>
                  );
                })}
              </div>
              {projectScopeReady && searchScope === "sessions" && (
                <ChatAgentFilter
                  className="self-center md:absolute md:right-6 md:top-1/2 md:-translate-y-1/2"
                  value={new URLSearchParams(location.search).get("agent") ?? ""}
                  allProjects={searchAllProjects}
                  onChange={(agentId) => {
                    const next = new URLSearchParams(location.search);
                    next.set("agent", agentId);
                    navigate(`/search?${next.toString()}`, { replace: true });
                  }}
                />
              )}
            </div>
          </div>
        )}
        <main
          ref={mainContentRef}
          data-sidebar-page-surface
          // Site-assist fallback marker: every routed page advertises its
          // resolved title, so the assistant can locate the operator even on
          // pages without an assist definition.
          data-assist-surface={info.title}
          className={`flex-1 min-h-0 min-w-0 overflow-hidden relative z-10${assistTransitionCls}`}
          style={{
            // Reserve space for the bottom tab bar on mobile. Drop the 64px
            // reservation whenever the bar is hidden (fullscreen Preview, voice
            // mode, or the keyboard). With the keyboard open also drop the safe-area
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
            // The mobile assist tab strip is fixed under the topbar, so the
            // page starts below it rather than under it.
            paddingTop: mobileAssistTabsVisible ? `${MOBILE_ASSIST_TABS_HEIGHT_PX}px` : undefined,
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
        {/* Mobile-only shell: tab bar at the bottom + the main sidebar in a
            modal left drawer. */}
        {isMobile && !offlineReadingMode ? (
          <>
            {/* Kept mounted while previewing so it can slide down (and bounce
                back) rather than vanish. */}
            <BottomTabBar
              collapsed={hideBottomBar}
              onOpenMenu={() => setMobileSidebarOpen(true)}
            />
            <MobileSidebarDrawer
              open={mobileSidebarOpen}
              onOpenChange={setMobileSidebarOpen}
              triggerRef={mobileMenuButtonRef}
            />
          </>
        ) : null}
      </div>
    </SidebarCollapseProvider>
  );
}
