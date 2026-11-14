/**
 * The provider status control and its tabbed panel (private-repo/1p/plans/ui-shell/ B28:
 * moved out of Layout.tsx with its behaviour unchanged).
 *
 * Shows instant local token counts and upgrades to provider rate-limit bars
 * once usage.status resolves (lazy, with 10s timeout). One tab per provider
 * account in the operator's own order, re-read each time the panel opens,
 * plus the background-services tab; alerts (issue, error, cooldown, usage at
 * 85% or more) with per-provider mutes, the cooldown clear with its toast, the
 * service status link and the refresh footer. The panel is z-[600] so it
 * clears the site-assist panel (z-40) and dialogs (z-50):
 * engram/concepts/projects/header-status-panel.md.
 *
 * Two triggers for one panel, both floating with the panel below them at the
 * corner's placement, its nub pointing at the trigger and all four corners
 * rounded (CORNER_POPUP_PLACEMENT, B45; data-shell-corner, index.css) while
 * the HEADER_POPOVER_MARKER backing stays for ClearType. `corner` is the h-8
 * opaque round trigger for the floating status corner (rulings 4, 9 and B22):
 * bg-card on the raised tier with the plug glyph, the form the corner shows on
 * a phone, where the pill is left out. `readout` is the corner's text segment
 * (B16, B31): the plug glyph, the account count and a muted "ok" inside the
 * corner's pill, or the red alert fill with its count (no ripple), with the
 * same panel below it. It renders nothing until the accounts have been read,
 * so the pill never shows a zero that is only a pending answer.
 *
 * The pure helpers (chips, ordering, tabs, alerts) live in ./header-chips.ts.
 */
import { Check, X, ChevronLeft, ChevronRight, Activity, ExternalLink, Plug, RefreshCw, Snowflake, Volume2, VolumeX, MoreVertical } from "lucide-react";
import { useMemo, useState, useEffect, useRef, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import {
  useProviderUsage,
  useProviderAccounts,
  useProviderCooldownState,
  useProviderHealth,
  clearAccountCooldown,
  type ProviderUsageSnapshot,
  type ProviderAccount,
} from "@/gateway/jobsApi";
import {
  formatProviderUsageBalance,
  providerUsageAccountIssue,
  type ProviderAccountCooldown,
  type ProviderAccountIssue,
} from "@/gateway/providerUsage";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useRoutingApi } from "@/gateway/routing";
import { ExtraUsageRow } from "@/components/ExtraUsageRow";
import { UsageBar, usageBarColor } from "@/components/UsageBar";
import { toast } from "sonner";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ProviderDetailModal, providerStatusUrl } from "@/components/ProviderDetailModal";
import {
  PassthroughIndicatorView,
  PassthroughTabLabel,
  useGatewayClients,
} from "@/components/PassthroughIndicator";
import { useAlertAttention } from "@/hooks/use-alert-attention";
import { AnthropicBurst, OpenAISwirl } from "@/components/icons/ProviderIcons";
import { getHiddenHorizontalItemValues, getHorizontalScrollState } from "@/lib/horizontal-scroll";
import { HEADER_POPOVER_MARKER } from "@/lib/header-popover";
import {
  CORNER_POPUP_PLACEMENT,
  CORNER_SEGMENT_CLASS,
  SEGMENT_ICON_CLASS,
  SEGMENT_ICON_STROKE,
  SegmentDim,
  ShellTouchReach,
} from "../corner-segments";
import {
  firstDegradedProviderTabValue,
  providerStatusTabClassName,
} from "@/lib/provider-status-tabs";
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
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { accountDisplayName } from "@/lib/accountName";
import { cn } from "@/lib/utils";
import {
  BACKGROUND_STATUS_TAB_VALUE,
  STATUS_PANEL_HORIZONTAL_CHROME_PX,
  STATUS_PANEL_MIN_WIDTH_PX,
  STATUS_TAB_GAP_PX,
  STATUS_TAB_WIDTH_PX,
  buildHeaderChips,
  buildHeaderStatusTabs,
  cooldownForChip,
  formatHeaderChipValue,
  formatRemaining,
  formatTokenCount,
  headerChipAlertStateKey,
  headerChipMeterPercents,
  headerStatusFreshness,
  resolveHeaderProviderAlert,
  sortHeaderChipsByProviderOrder,
  type HeaderChip,
  type HeaderStatusTab,
  type SessionTokenUsage,
  type SessionTokenWindowBucket,
} from "./header-chips";

export interface ProviderStatusIndicatorProps {
  /**
   * `corner` (default): the floating status corner's round trigger, with the
   * panel opening below it. `readout`: the corner's text segment inside its
   * pill, the same panel below.
   */
  variant?: "corner" | "readout";
}

/** Friendly label for the usage-panel header. The runtime reports the ChatGPT
 *  subscription provider as "Codex"; show the brand names operators recognise.
 *  `heading` is the panel's own heading row, in sentence case (B37, B61); the
 *  details modal keeps the product name's capital. */
function providerPanelLabel(displayName: string, { heading = false }: { heading?: boolean } = {}): string {
  const noun = heading ? "subscription" : "Subscription";
  if (/codex|chatgpt/i.test(displayName)) return `ChatGPT ${noun}`;
  if (/claude|anthropic/i.test(displayName)) return `Claude ${noun}`;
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

/** Signed-in identity block for a subscription provider: the account's name (its own name, else its email, else
 *  the provider's), the branded plan tier as a badge, org name, and
 *  the status line. The raw rate tier is intentionally not shown -- the plan
 *  tier ("Max 20x", "Pro", ...) conveys it in human terms. */
function AccountSummary({
  account,
  providerName,
  onOpenDetails,
}: {
  account: ProviderAccount;
  /** The provider's name, what the account is called when it has neither a name nor an email. */
  providerName: string;
  onOpenDetails: () => void;
}) {
  const tier = planTierLabel(account);
  const verified = !!account.email && detailFlag(account, "emailVerified");
  // Never render a blank identity row: the account's name by the one rule (its name, else its email, else the
  // provider's); the plan tier is its own chip beside it.
  const primary = accountDisplayName({ accountName: account.customName, email: account.email, providerName });

  // The whole block opens the full-detail modal; the chevron signals it. Its
  // heading is the panel's header row above it (B61). The hover is opaque
  // (ruling 4), on the Active tone in dark, where the hover tone is the
  // popover's own colour.
  return (
    <button
      type="button"
      onClick={onOpenDetails}
      title="View full account details"
      className="group h-full w-full px-3 pb-2 pt-1 text-left transition-colors hover:bg-accent dark:hover:bg-sidebar-primary"
    >
      <div className="flex items-center gap-1.5">
        {/* ChatGPT exposes emailVerified via details; Claude doesn't. */}
        {verified && (
          <Check className="w-3 h-3 shrink-0 text-[hsl(var(--status-done))]" aria-label="Email verified" />
        )}
        <span className="text-[13px] font-medium text-foreground truncate" title={primary}>
          {primary}
        </span>
        {/* Branded plan tier -- a separate chip only when an email leads. */}
        {(tier ?? account.planLabel) && (
          <span className="shrink-0 rounded-full bg-primary/10 text-primary text-xs font-semibold px-1.5 py-0.5 leading-none">
            {tier ?? account.planLabel}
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

/** The strip's scroll arrows and More (B61): bare round buttons on the popover,
 *  outside the track. Hover is the Active tone in dark, where the hover tone is
 *  the popover's own colour; disabled changes colour, never opacity. 32px for
 *  a finger. */
const STRIP_EDGE_BUTTON_CLASS =
  "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors "
  + "hover:bg-accent hover:text-foreground dark:hover:bg-sidebar-primary disabled:pointer-events-none disabled:text-input "
  + "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-popover";

/** The strip track's width inside its 3px inset, and the gap between tiles. */
function stripTrackMetrics(list: HTMLElement): { inner: number; gap: number } {
  const style = getComputedStyle(list);
  return {
    inner: list.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0),
    gap: parseFloat(style.columnGap) || 0,
  };
}

/** The value row's type, shared by the provider tiles and Background services. */
const TILE_VALUE_CLASS = "whitespace-nowrap text-[12.5px] font-semibold leading-none tabular-nums tracking-[-0.015em]";

/**
 * A tile's meter (private-repo/1p/plans/ui-shell/ B61): one short bar per usage window, in
 * the order of the value's numbers, so "13/96/100" reads as fine, full, full
 * at a glance. The fills are UsageBar's colours, so a tile and the bars in its
 * panel never disagree. A tile without windows keeps an invisible groove, so
 * every value sits on the same line.
 */
function ProviderStatusMeter({ percents, selected }: { percents: number[] | null; selected: boolean }) {
  if (!percents) {
    return (
      <span aria-hidden className="invisible flex h-[3px] w-12">
        <span className="flex-1" />
      </span>
    );
  }
  return (
    <span aria-hidden className="flex h-[3px] w-12 gap-0.5">
      {percents.map((percent, index) => (
        <span
          key={index}
          className={cn(
            "relative flex-1 overflow-hidden rounded-full bg-input [corner-shape:round]",
            // On the light hover tone the hairline groove vanishes; it takes
            // the page tone there. Dark keeps the hairline, which reads.
            !selected && "group-hover/tile:bg-background dark:group-hover/tile:bg-input",
          )}
        >
          <span
            className={cn("absolute inset-y-0 left-0 rounded-full [corner-shape:round]", usageBarColor(percent))}
            style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
          />
        </span>
      ))}
    </span>
  );
}

/**
 * A provider tile's face (B61), in three rows: the logo with the account's
 * short name and one status mark, the compact value, and the meter. The mark
 * shows only the exceptions: the unread alert dot, or the crossed speaker when
 * the provider is muted for good. The dot is keyed on the alert, so it pulses
 * three times when an alert arrives and never again for a change of selection.
 */
function ProviderStatusTileFace({
  tab,
  selected,
  alertStateKey,
  muteMode,
}: {
  tab: HeaderStatusTab;
  selected: boolean;
  alertStateKey: string | null;
  muteMode: ProviderAlertMuteMode;
}) {
  const value = formatHeaderChipValue(tab.chip);
  const quiet = value === "·" && alertStateKey === null;
  return (
    <>
      <span className="flex h-3.5 max-w-full items-center justify-center gap-1">
        <ProviderStatusGlyph family={tab.chip.family} />
        {tab.shortLabel ? (
          <span
            className={cn(
              "min-w-0 max-w-16 truncate text-[11px] font-medium leading-[14px]",
              selected ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {tab.shortLabel}
          </span>
        ) : null}
        {muteMode === "forever" ? (
          <VolumeX className="h-3 w-3 shrink-0 text-muted-foreground" strokeWidth={2.25} aria-hidden />
        ) : muteMode === "none" && alertStateKey ? (
          <span
            key={alertStateKey}
            aria-label="Alert"
            data-alert-dot=""
            className="alert-dot-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-red-700 [corner-shape:round] dark:bg-red-400"
          />
        ) : null}
      </span>
      <span className={cn(TILE_VALUE_CLASS, quiet && "font-medium text-muted-foreground")}>{value}</span>
      <ProviderStatusMeter percents={headerChipMeterPercents(tab.chip)} selected={selected} />
    </>
  );
}

/** A hidden tile's name in the overflow menu: the family leads unless the
 *  label already starts with it ("Claude D1", "Claude 2", "ChatGPT"). */
function overflowTabName(tab: HeaderStatusTab): string {
  return tab.label === tab.chip.family || tab.label.startsWith(tab.chip.family)
    ? tab.label
    : `${tab.chip.family} ${tab.label}`;
}

/**
 * The provider's alert mute (B61): a toggle in the selected provider's header
 * row, one per provider, each in its own panel. Three looks: a muted speaker
 * normally; the speaker in the alert red while an alert is current (seen
 * included), as the control has always shown it; pressed on the Active tone
 * when muted for good. The visible word starts the accessible name (WCAG
 * 2.5.3). Hover is the Active tone in dark, where the hover tone is the
 * popover's own colour.
 */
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
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full pl-2 pr-2.5 text-xs font-medium transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-popover",
        permanentlyMuted
          ? "bg-sidebar-primary text-foreground"
          : "text-muted-foreground hover:bg-accent hover:text-foreground dark:hover:bg-sidebar-primary",
      )}
      aria-label={label}
      aria-pressed={permanentlyMuted}
      title={label}
    >
      {permanentlyMuted ? (
        <VolumeX className="h-[15px] w-[15px] shrink-0" strokeWidth={1.75} aria-hidden />
      ) : (
        <Volume2
          className={cn("h-[15px] w-[15px] shrink-0", alertStateKey && "text-red-700 dark:text-red-400")}
          strokeWidth={1.75}
          aria-hidden
        />
      )}
      <span>{permanentlyMuted ? "Unmute" : "Mute"}</span>
    </button>
  );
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
  providerName,
  cooled,
  healthIssue,
  alertStateKey,
  muteMode,
  nowTick,
  onClose,
  onOpenDetails,
  onStatusRefresh,
  onMuteForever,
  onUnmute,
}: {
  chip: HeaderChip;
  /** The tab's title ("Claude: D1"), which the mute toggle's name carries. */
  providerName: string;
  cooled: ProviderAccountCooldown | null;
  healthIssue: ProviderAccountIssue | null;
  alertStateKey: string | null;
  muteMode: ProviderAlertMuteMode;
  nowTick: number;
  onClose: () => void;
  onOpenDetails: () => void;
  onStatusRefresh: () => void;
  onMuteForever: () => void;
  onUnmute: () => void;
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
  const panelTitle = providerPanelLabel(chip.provider?.displayName ?? chip.family, { heading: true });

  return (
    <div>
      {/* The panel's header row (B61): the heading, in sentence case, and the
          provider's alert mute on the right. The mute used to sit above each
          tile in the strip, a row of speakers; each provider's toggle now
          lives in its own panel, and the tiles show only the exceptions.
          The move waits on the operator's yes (B61); the fallback is a
          24px speaker row above the tiles. */}
      <div className="flex min-h-10 items-center justify-between gap-3 pl-3 pr-2.5 pt-3">
        <span className="truncate text-xs font-medium text-muted-foreground">{panelTitle}</span>
        <ProviderAlertMuteControl
          providerName={providerName}
          alertStateKey={alertStateKey}
          muteMode={muteMode}
          onMuteForever={onMuteForever}
          onUnmute={onUnmute}
        />
      </div>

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
            <AccountSummary account={chip.account} providerName={chip.family} onOpenDetails={onOpenDetails} />
          ) : null}
        </div>

        {showAlertNotice && (
          <div className="min-w-0 flex-[1_1_10rem] self-center p-2">
            {providerError || providerIssue ? (
              <Notice tone="danger" accent className="h-full content-start">
                <X aria-hidden="true" />
                {providerIssue ? (
                  <>
                    <NoticeTitle>{providerIssue.title}</NoticeTitle>
                    <NoticeText>{providerIssue.message}</NoticeText>
                    {providerIssue.detail && (
                      <NoticeText className="mt-0.5 break-words opacity-80">{providerIssue.detail}</NoticeText>
                    )}
                  </>
                ) : signedOut ? (
                  <>
                    <NoticeText>Signed out: this account's sign-in has expired.</NoticeText>
                    <NoticeText>Reconnect it under Settings → Accounts to use it again.</NoticeText>
                  </>
                ) : (
                  <>
                    <NoticeTitle>Provider error</NoticeTitle>
                    <NoticeText className="break-words">{providerError}</NoticeText>
                  </>
                )}
              </Notice>
            ) : resolvedCooldown ? (
              <Notice tone="warning" accent className="h-full content-start">
                <Snowflake aria-hidden="true" />
                <NoticeText>Paused, over its usage limit.</NoticeText>
                <NoticeText>
                  Back in{" "}
                  <span className="font-semibold tabular-nums">
                    {formatRemaining(resolvedCooldown.until - nowTick)}
                  </span>
                </NoticeText>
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
                  className="mt-1.5 inline-flex items-center justify-self-start rounded-md border border-border px-2 py-0.5 text-xs font-medium transition-colors hover:bg-muted"
                >
                  Clear cooldown
                </button>
              </Notice>
            ) : alertStateKey ? (
              <Notice tone="warning" accent className="h-full content-start">
                <Activity aria-hidden="true" />
                <NoticeTitle>Usage alert</NoticeTitle>
                <NoticeText>Provider usage is at 85% or above.</NoticeText>
              </Notice>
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

export function ProviderStatusIndicator({ variant = "corner" }: ProviderStatusIndicatorProps) {
  const readout = variant === "readout";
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
  // Each tile's width when the track is too narrow for them all (null: the
  // tile class's own 76px). See fitTilesToTrack.
  const [tileBasis, setTileBasis] = useState<number | null>(null);

  // The operator's provider order, the same list the Accounts page sorts its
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
  // The attention motion runs three times and stops, the button staying red
  // (B50, the 2026-07-13 ruling). Keyed on the alerts themselves, so a new or
  // changed alert remounts the animated pieces and plays them again.
  const providerAttentionKey = activeAlertKeys.join("|");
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

  // On a track too narrow for every tile (a phone, or a capped panel), the
  // tiles share its width in whole tiles. With the track's snap, every resting
  // position then shows whole tiles only, and no value is cut through its
  // digits at either edge ("18/36/55" read "3/36/55"). A track wide enough
  // for all of them is unchanged: the tiles grow to fill it as before. The
  // 1px of slack keeps a panel sized for all its tiles from dropping to one
  // tile fewer per page over a rounding error.
  const fitTilesToTrack = useCallback(() => {
    const list = tabsListRef.current;
    if (!list) return;
    const { inner, gap } = stripTrackMetrics(list);
    if (inner <= 0) return;
    const perPage = Math.max(1, Math.floor((inner + gap + 1) / (STATUS_TAB_WIDTH_PX + gap)));
    const next = Math.max(STATUS_TAB_WIDTH_PX, (inner - (perPage - 1) * gap) / perPage);
    setTileBasis((current) => (current !== null && Math.abs(current - next) < 0.25 ? current : next));
  }, []);

  useEffect(() => {
    if (!open) return;
    const list = tabsListRef.current;
    if (!list) return;

    const measure = () => {
      fitTilesToTrack();
      updateTabScroll();
    };
    const frame = window.requestAnimationFrame(measure);
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
    // tileBasis: re-measure the scroll state once the tiles take a new width.
  }, [open, tabs, tileBasis, fitTilesToTrack, updateTabScroll]);

  // The arrows page by a track's width of whole tiles, and the snap lands
  // each page on a tile's start.
  const scrollTabs = useCallback((direction: -1 | 1) => {
    const list = tabsListRef.current;
    if (!list) return;
    const { inner, gap } = stripTrackMetrics(list);
    list.scrollBy({ left: direction * Math.max(STATUS_TAB_WIDTH_PX, inner + gap), behavior: "smooth" });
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
  const tileStyle = tileBasis === null ? undefined : { flexBasis: tileBasis };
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

  // The readout shows the account count, so it waits for the accounts.
  if (readout && accounts === null) return null;

  const triggerLabel = hasProviderAlert
    ? `Provider status (${alertCount} alert${alertCount === 1 ? "" : "s"})`
    : mutedAlertCount > 0
      ? `Provider status (${mutedAlertCount} alert${mutedAlertCount === 1 ? "" : "s"} muted)`
      : "Provider status";
  const triggerTitle = hasProviderAlert
    ? "Provider alert: open status"
    : mutedAlertCount > 0
      ? "Provider alerts muted: open status"
      : "Provider status";

  return (
    <>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          {readout ? (
            // The corner's segment (the mock's .seg with the plug glyph): a
            // direct child of the pill, which supplies its edges. An alert
            // fills it red with the alert count where the ok state shows the
            // account count. The fill is the whole of the alert: no ripple,
            // whose ring stood 2px outside a middle segment as a square above
            // and below the round pill (the check:corner finding).
            <button
              type="button"
              data-shell-corner-readout="providers"
              className={cn(
                CORNER_SEGMENT_CLASS,
                "relative select-none",
                hasProviderAlert &&
                  "bg-destructive text-destructive-foreground hover:bg-destructive/90 data-[state=open]:bg-destructive/90",
              )}
              aria-label={triggerLabel}
              title={triggerTitle}
            >
              <span
                key={`shake-${providerAttentionKey}`}
                className={`inline-flex ${
                  hasProviderAlert && shouldAnimateProviderAlert ? "alert-bell-icon-flash" : ""
                }`}
              >
                <Plug className={SEGMENT_ICON_CLASS} strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
              </span>
              {hasProviderAlert ? (
                <>
                  {alertCount}
                  <SegmentDim className="text-destructive-foreground">{alertCount === 1 ? "alert" : "alerts"}</SegmentDim>
                </>
              ) : (
                <>
                  {chips.length}
                  <SegmentDim>ok</SegmentDim>
                </>
              )}
            </button>
          ) : (
          <button
            type="button"
            className={cn(
              "group relative flex items-center justify-center transition-all",
              // The floating row's surface (.shell-float, B34) as a 32px circle.
              "shell-float w-8",
              hasProviderAlert
                ? "border border-destructive bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90"
                // Open, it takes the pressed tone the mock gives its round buttons.
                : "text-foreground hover:bg-accent data-[state=open]:bg-accent",
            )}
            aria-label={triggerLabel}
            title={triggerTitle}
          >
            {/* The shake animates a wrapper span, not the svg: Chrome cannot
                run transform animations on SVG elements on the compositor, so
                animating the icon directly ticked style + commit on the main
                thread for as long as the alert stayed unacknowledged. */}
            <span
              key={`shake-${providerAttentionKey}`}
              className={`inline-flex ${
                hasProviderAlert && shouldAnimateProviderAlert ? "alert-bell-icon-flash" : ""
              }`}
            >
              {/* The plug, as the segment and the corner's menu show it. */}
              <Plug
                className={cn(
                  SEGMENT_ICON_CLASS,
                  hasProviderAlert && "text-destructive-foreground",
                )}
                strokeWidth={SEGMENT_ICON_STROKE}
                aria-hidden="true"
              />
            </span>
            {hasProviderAlert && shouldAnimateProviderAlert ? (
              <span key={`ripple-${providerAttentionKey}`} aria-hidden="true" data-alert-ripple className="alert-bell-ripple" />
            ) : null}
            {/* On a phone, where this round form stands in for the segment,
                a finger gets about 44px (dev-skills/ui-responsive). */}
            <ShellTouchReach />
          </button>
          )}
        </PopoverTrigger>
        {/* The corner's placement and nub (B45). The content stays unclipped
            so the nub, which Radix draws just outside it, shows; the tabs
            clip instead, at the panel's own rounding. */}
        <PopoverContent
          {...CORNER_POPUP_PLACEMENT}
          {...HEADER_POPOVER_MARKER}
          data-shell-corner=""
          style={{ width: `min(${statusPanelWidth}px, calc(100vw - 2rem))` }}
          className="z-[600] flex max-h-[calc(100vh-5rem)] w-auto max-w-[calc(100vw-2rem)] flex-col p-0"
        >
          <Tabs value={activeTab} onValueChange={setSelectedTab} className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[inherit]">
            {/* The strip (private-repo/1p/plans/ui-shell/ B61): the demo's segmented control
                at tile size. One recessed track in the sidebar tone holds flat
                tiles; the selected one lifts as a surface card, the strip's
                only shadow. No borders: the track's tone step separates the
                strip from the panel below. The scroll arrows and the hidden
                tabs' menu sit outside the track, on the popover, and show only
                when the tiles overflow. The track's 12px corners are the 9px
                tiles' plus the 3px inset, so a lifted end tile keeps an even
                gap. It snaps each tile's start to that inset, so a scroll
                never stops with a value cut through its digits. */}
            <div className="shrink-0 px-2 pt-2">
              <div className="flex items-center gap-0.5">
                {(tabScroll.canScrollLeft || tabScroll.canScrollRight) && (
                  <button
                    type="button"
                    onClick={() => scrollTabs(-1)}
                    disabled={!tabScroll.canScrollLeft}
                    className={STRIP_EDGE_BUTTON_CLASS}
                    aria-label="Scroll status tabs left"
                    title="Scroll tabs left"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                )}
                <TabsList
                  ref={tabsListRef}
                  onScroll={updateTabScroll}
                  variant={null}
                  className="min-w-0 flex-1 snap-x snap-mandatory justify-start gap-0.5 rounded-[12px] bg-sidebar p-[3px] scroll-px-[3px]"
                  aria-label="Provider status"
                >
                  {tabs.map((tab) => {
                    const tabAlertState = alertStates[tab.chip.key] ?? null;
                    const tabMuteMode = getProviderAlertMuteMode(
                      alertMutes,
                      tab.chip.key,
                      tabAlertState,
                    );
                    const selected = activeTab === tab.value;
                    return (
                      <TabsTrigger
                        key={tab.value}
                        value={tab.value}
                        variant={null}
                        data-status-tab-value={tab.value}
                        style={tileStyle}
                        aria-label={`${tab.title}, ${formatHeaderChipValue(tab.chip)}${
                          tabMuteMode === "forever"
                            ? ", alerts muted"
                            : tabMuteMode === "state"
                              ? ", alert seen"
                              : ""
                        }`}
                        title={tab.title}
                        className={providerStatusTabClassName({ degraded: tabAlertState !== null, selected })}
                      >
                        <ProviderStatusTileFace
                          tab={tab}
                          selected={selected}
                          alertStateKey={tabAlertState}
                          muteMode={tabMuteMode}
                        />
                      </TabsTrigger>
                    );
                  })}
                  <TabsTrigger
                    value={BACKGROUND_STATUS_TAB_VALUE}
                    variant={null}
                    data-status-tab-value={BACKGROUND_STATUS_TAB_VALUE}
                    style={tileStyle}
                    aria-label="Background services"
                    title="Background services"
                    className={providerStatusTabClassName({
                      degraded: false,
                      selected: activeTab === BACKGROUND_STATUS_TAB_VALUE,
                    })}
                  >
                    <PassthroughTabLabel clients={backgroundClients} />
                  </TabsTrigger>
                </TabsList>
                {(tabScroll.canScrollLeft || tabScroll.canScrollRight) && (
                  <button
                    type="button"
                    onClick={() => scrollTabs(1)}
                    disabled={!tabScroll.canScrollRight}
                    className={STRIP_EDGE_BUTTON_CLASS}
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
                        // Open, it keeps the Active tone (B60: keyed on aria-expanded).
                        className={cn(STRIP_EDGE_BUTTON_CLASS, "aria-expanded:bg-sidebar-primary aria-expanded:text-foreground")}
                        aria-label="Show hidden status tabs"
                        title="More status tabs"
                      >
                        <MoreVertical className="h-4 w-4" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="z-[650] min-w-[248px]">
                      <DropdownMenuLabel>More providers</DropdownMenuLabel>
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
                            className="gap-[9px]"
                          >
                            <ProviderStatusGlyph family={tab.chip.family} />
                            <span className="min-w-0 flex-1 truncate">{overflowTabName(tab)}</span>
                            <span
                              className={cn(
                                "shrink-0 text-[13px] tabular-nums",
                                tabAlertState
                                  ? "font-medium text-red-700 dark:text-red-400"
                                  : "text-muted-foreground",
                              )}
                            >
                              {formatHeaderChipValue(tab.chip)}
                            </span>
                            {!tabMuted && tabAlertState && (
                              <span
                                className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-700 [corner-shape:round] dark:bg-red-400"
                                aria-label="Alert"
                              />
                            )}
                            {tabMuteMode === "forever" ? (
                              <VolumeX className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-label="Alerts muted" />
                            ) : (
                              <Volume2
                                className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60"
                                aria-label={tabMuteMode === "state" ? "Alert seen" : "Alerts unmuted"}
                              />
                            )}
                          </DropdownMenuItem>
                        );
                      })}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {tabs.map((tab) => {
                const tabAlertState = alertStates[tab.chip.key] ?? null;
                return (
                  <TabsContent key={tab.value} value={tab.value} className="mt-0">
                    <ProviderStatusTab
                      chip={tab.chip}
                      providerName={tab.title}
                      cooled={cooldownForChip(cooldowns, tab.chip.profileId)}
                      healthIssue={
                        tab.chip.profileId ? (healthIssues[tab.chip.profileId] ?? null) : null
                      }
                      alertStateKey={tabAlertState}
                      muteMode={getProviderAlertMuteMode(alertMutes, tab.chip.key, tabAlertState)}
                      nowTick={nowTick}
                      onClose={() => setOpen(false)}
                      onOpenDetails={() => {
                        setOpen(false);
                        setDetailsChipKey(tab.chip.key);
                      }}
                      onStatusRefresh={refreshLocalProviderStatus}
                      onMuteForever={() => {
                        setAlertMutes((current) =>
                          withProviderAlertMuteForever(current, tab.chip.key),
                        );
                      }}
                      onUnmute={() => {
                        // Unmuting a provider whose alert is current re-applies
                        // the seen state, so the alert does not ring again.
                        setAlertMutes((current) => {
                          const unmuted = withoutProviderAlertMute(current, tab.chip.key);
                          return tabAlertState
                            ? withProviderAlertMute(unmuted, tab.chip.key, tabAlertState)
                            : unmuted;
                        });
                      }}
                    />
                  </TabsContent>
                );
              })}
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
                  navigate("/admin/accounts");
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
