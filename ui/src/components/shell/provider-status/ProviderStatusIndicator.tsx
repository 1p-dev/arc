/**
 * The provider status control and its panel (private-repo/1p/plans/ui-shell/ B28: moved out of Layout.tsx;
 * redrawn 2026-11-14, Frank: "a proper redesign of this, as you did with the other one").
 *
 * The panel is a strip of tiles, one per account in the operator's own order (re-read each time the panel opens),
 * active accounts first (./tile-order.ts), plus Background services; under it the selected account's detail
 * (./AccountStatusDetail.tsx), then the freshness line with its refresh and "Manage accounts". Each tile names the
 * account and gives one state in words (./tile-state.ts): its most-used limit as a meter with its percentage,
 * "Paused" and when it is back, "Idle", "Signed out". Alerts (a problem, a cooldown, usage at 85% or more) with
 * per-account mutes, the cooldown clear with its toast and the service status link are unchanged. The panel is
 * z-[600] so it clears the site-assist panel (z-40) and dialogs (z-50): engram/concepts/projects/header-status-panel.md.
 *
 * The panel's width never depends on how many tiles there are: 34rem on a desktop (the account window's
 * single-column width), the screen less 8px a side on a phone. It grew with the tiles before, so with two accounts it
 * was two tiles wide and a cooldown's sentence stood in a tall column of single words. A strip with more tiles than
 * fit scrolls, with arrows and a menu of the hidden ones.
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
import { ChevronLeft, ChevronRight, Plug, RefreshCw, VolumeX, Volume2, MoreVertical } from "lucide-react";
import { useMemo, useState, useEffect, useRef, useCallback } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  useProviderUsage,
  useProviderAccounts,
  useProviderCooldownState,
  useProviderHealth,
} from "@/gateway/jobsApi";
import type { ProviderAccountIssue } from "@/gateway/providerUsage";
import { useGatewayStatus } from "@/gateway/hooks";
import { useRoutingApi } from "@/gateway/routing";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import {
  PassthroughIndicatorView,
  PassthroughTabLabel,
  useGatewayClients,
} from "@/components/PassthroughIndicator";
import { useAlertAttention } from "@/hooks/use-alert-attention";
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
  type ProviderAlertMutes,
  type ProviderAlertStates,
} from "@/lib/provider-alert-mutes";
import { cn } from "@/lib/utils";
import {
  BACKGROUND_STATUS_TAB_VALUE,
  STATUS_TAB_WIDTH_PX,
  buildHeaderChips,
  buildHeaderStatusTabs,
  cooldownForChip,
  headerChipAlertStateKey,
  headerStatusFreshness,
  sortHeaderChipsByProviderOrder,
} from "./header-chips";
import { headerChipTileState, tileStateWords, tileValueText, type HeaderTileState } from "./tile-state";
import { orderChipsActiveFirst, tileOrderParts } from "./tile-order";
import { useHeldTileOrder } from "./useHeldTileOrder";
import { ProviderStatusGlyph, ProviderStatusTileFace } from "./StatusTileFace";
import { AccountStatusDetail } from "./AccountStatusDetail";
import { accountHasDetails, planTierLabel, providerPanelLabel } from "./account-plan";
import { useSessionTokenUsage } from "./useSessionTokenUsage";
import { useAccountUses } from "./useAccountUses";

/**
 * The panel's width, fixed (Frank, 2026-11-14: "with less providers in the top this shows a huge vertical column of
 * text where paused is"): the account window's single-column width on a desktop, the screen less the corner's 8px
 * collision padding a side on a phone, where it spans the screen as a sheet would. Never a function of the tiles.
 */
export const STATUS_PANEL_WIDTH_CLASS = "w-[min(34rem,calc(100vw-1rem))]";

export interface ProviderStatusIndicatorProps {
  /**
   * `corner` (default): the floating status corner's round trigger, with the
   * panel opening below it. `readout`: the corner's text segment inside its
   * pill, the same panel below.
   */
  variant?: "corner" | "readout";
}

/** The strip's scroll arrows and More (B61): bare round buttons on the popover,
 *  outside the track. Hover is the Active tone in dark, where the hover tone is
 *  the popover's own colour; disabled changes colour, never opacity. 32px,
 *  reaching 44px on a touch screen through ShellTouchReach. */
const STRIP_EDGE_BUTTON_CLASS =
  "relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors "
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
  // tile class's own 96px). See fitTilesToTrack.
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
  const usualChips = useMemo(
    () => sortHeaderChipsByProviderOrder(unorderedChips, providerOrder, accounts?.accountOrder),
    [unorderedChips, providerOrder, accounts?.accountOrder],
  );
  const healthIssues = useMemo(
    () =>
      Object.fromEntries(
        (providerHealth?.issues ?? []).map((issue) => [issue.profileId, issue]),
      ) as Record<string, ProviderAccountIssue>,
    [providerHealth?.issues],
  );
  // What each tile says, from the same feeds as its alert, so a tile and its detail never disagree.
  const tileStates = useMemo<Record<string, HeaderTileState>>(
    () =>
      Object.fromEntries(
        usualChips.map((chip) => [
          chip.key,
          headerChipTileState(
            chip,
            cooldownForChip(cooldowns, chip.profileId),
            chip.profileId ? (healthIssues[chip.profileId] ?? null) : null,
          ),
        ]),
      ),
    [usualChips, cooldowns, healthIssues],
  );
  // The strip's order (./tile-order.ts): active accounts first, those whose provider supplies usage ahead, each part
  // in the usual order, as one list. Held still while the panel is open, so nothing moves under the operator's eye.
  const liveTileParts = useMemo(() => tileOrderParts(usualChips, tileStates), [usualChips, tileStates]);
  const {
    parts: tileParts,
    hold: holdTileOrder,
    holdAfterRefresh: holdTileOrderAfterRefresh,
    release: releaseTileOrder,
  } = useHeldTileOrder(liveTileParts, usageRefreshing);
  const chips = useMemo(() => orderChipsActiveFirst(usualChips, tileParts), [usualChips, tileParts]);
  const tabs = useMemo(() => buildHeaderStatusTabs(chips), [chips]);
  // Polled here rather than inside the panel: the tab strip shows the live
  // count, so the figure has to exist whether or not that tab is the open one.
  const backgroundClients = useGatewayClients();
  // With nothing chosen, the first tile: the first active account, by the order above.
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
  // The tiles take their new order once the usage read lands, not while it is under way. The account on show stays
  // chosen, so the detail below does not switch to whichever tile lands first.
  const refreshProviderPanel = useCallback(() => {
    refetchProviderUsage();
    refreshLocalProviderStatus();
    setSelectedTab(activeTab);
    holdTileOrderAfterRefresh();
  }, [activeTab, holdTileOrderAfterRefresh, refetchProviderUsage, refreshLocalProviderStatus]);
  const activeChip = tabs.find((tab) => tab.value === activeTab)?.chip ?? null;
  const panelFreshness = headerStatusFreshness(activeChip, providerData?.updatedAt, nowTick);
  // Spin for the runtime's own in-flight read as well as ours, so the icon
  // tells the truth whoever asked.
  const refreshInFlight = usageRefreshing || Boolean(activeChip?.provider?.refreshing);
  // How the selected account bills, for its chips here and in the account window opened from it.
  const { usesFor } = useAccountUses(activeChip?.profileId, open);
  // Closed, the strip follows the live order, so it opens in the order of that moment and holds it.
  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      releaseTileOrder();
      return;
    }
    holdTileOrder();
    refreshLocalProviderStatus();
    const firstDegradedTab = firstDegradedProviderTabValue(tabs, alertStates);
    if (firstDegradedTab) selectStatusTab(firstDegradedTab);
    acknowledgeProviderAlerts();
    setAlertMutes((current) => withProviderAlertsSeen(current, alertStates));
  }, [
    acknowledgeProviderAlerts,
    alertStates,
    holdTileOrder,
    refreshLocalProviderStatus,
    releaseTileOrder,
    selectStatusTab,
    tabs,
  ]);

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
          data-provider-status-panel=""
          className={cn("z-[600] flex max-h-[calc(100dvh-5rem)] max-w-none flex-col p-0", STATUS_PANEL_WIDTH_CLASS)}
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
                    <ChevronLeft className="h-4 w-4" aria-hidden />
                    <ShellTouchReach />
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
                    const tileState = tileStates[tab.chip.key] ?? { kind: "idle" };
                    return (
                      <TabsTrigger
                        key={tab.value}
                        value={tab.value}
                        variant={null}
                        data-status-tab-value={tab.value}
                        data-tile-state={tileState.kind}
                        style={tileStyle}
                        aria-label={`${tab.label}, ${tileStateWords(tileState, nowTick)}${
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
                          state={tileState}
                          now={nowTick}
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
                    <PassthroughTabLabel
                      clients={backgroundClients}
                      selected={activeTab === BACKGROUND_STATUS_TAB_VALUE}
                    />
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
                    <ChevronRight className="h-4 w-4" aria-hidden />
                    <ShellTouchReach />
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
                        <MoreVertical className="h-4 w-4" aria-hidden />
                        <ShellTouchReach />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="z-[650] min-w-[248px]">
                      <DropdownMenuLabel>More accounts</DropdownMenuLabel>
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
                            <span className="min-w-0 flex-1 truncate">{tab.label}</span>
                            <span
                              className={cn(
                                "shrink-0 text-[13px] tabular-nums",
                                tabAlertState
                                  ? "font-medium text-red-700 dark:text-red-400"
                                  : "text-muted-foreground",
                              )}
                            >
                              {tileValueText(tileStates[tab.chip.key] ?? { kind: "idle" })}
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
                    <AccountStatusDetail
                      tab={tab}
                      state={tileStates[tab.chip.key] ?? { kind: "idle" }}
                      cooled={cooldownForChip(cooldowns, tab.chip.profileId)}
                      healthIssue={
                        tab.chip.profileId ? (healthIssues[tab.chip.profileId] ?? null) : null
                      }
                      alertStateKey={tabAlertState}
                      muteMode={getProviderAlertMuteMode(alertMutes, tab.chip.key, tabAlertState)}
                      uses={usesFor(tab.chip.profileId)}
                      now={nowTick}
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
            {/* The footer: how fresh the reading is with its refresh, and the way to the Accounts page. On a phone
                the link wraps under the freshness line rather than cutting "retrying in 3m" short. */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 border-t border-border py-1 pl-4 pr-2">
              <div className="flex min-w-0 items-center gap-0.5">
                {panelFreshness ? (
                  <span className="min-w-0 text-xs text-muted-foreground" data-panel-freshness>{panelFreshness}</span>
                ) : null}
                <button
                  type="button"
                  onClick={refreshProviderPanel}
                  aria-busy={refreshInFlight}
                  className={STRIP_EDGE_BUTTON_CLASS}
                  aria-label="Refresh provider status"
                  title="Refresh now"
                >
                  <RefreshCw aria-hidden className={cn("h-3.5 w-3.5", refreshInFlight && "animate-spin")} />
                  <ShellTouchReach />
                </button>
              </div>
              <Link
                to="/admin/accounts"
                onClick={() => setOpen(false)}
                className={cn(
                  "relative ml-auto inline-flex h-8 shrink-0 items-center rounded-full px-3 text-[13px] font-medium text-foreground transition-colors",
                  "hover:bg-accent dark:hover:bg-sidebar-primary",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-popover",
                )}
              >
                Manage accounts →
                <ShellTouchReach />
              </Link>
            </div>
          </Tabs>
        </PopoverContent>
      </Popover>

      {detailsChip && accountHasDetails(detailsChip.account) && (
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
          uses={usesFor(detailsChip.profileId)}
        />
      )}
    </>
  );
}

