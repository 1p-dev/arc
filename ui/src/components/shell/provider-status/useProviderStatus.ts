/**
 * The provider status's state, apart from where it is drawn (private-repo/1p/plans/mobile-shell/, section 04,
 * "the bell"): the accounts and their tiles, the alerts with their mutes and their attention, the strip's scroll, the
 * refresh and the account window's choice. The desktop corner's trigger (ProviderStatusIndicator) holds it for its
 * popover; on a phone the bell holds it, so the bell turns red on a provider alert and its sheet draws the same panel
 * (ProviderStatusPanel) in its place. `open` is whether the panel is on screen, wherever it is drawn.
 */
import { useMemo, useState, useEffect, useRef, useCallback, type SetStateAction } from "react";
import { useProjectOptional } from "@/contexts/ProjectContext";
import {
  useProviderUsage,
  useProviderAccounts,
  useProviderCooldownState,
  useProviderHealth,
} from "@/gateway/jobsApi";
import type { ProviderAccountIssue } from "@/gateway/providerUsage";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { DEFAULT_POOL_ID, listAccountPools, type AccountPool } from "@/gateway/accountPools";
import { subscribeModelCatalogRevision } from "@/gateway/modelCatalogRevision";
import { useRoutingApi } from "@/gateway/routing";
import { listProjectMemberIds } from "@/monitors/projects";
import { useGatewayClients } from "@/components/PassthroughIndicator";
import { useAlertAttention } from "@/hooks/use-alert-attention";
import { useChatPoolOnScreen } from "@/lib/chat-pool-on-screen";
import { getHiddenHorizontalItemValues, getHorizontalScrollState } from "@/lib/horizontal-scroll";
import { firstDegradedProviderTabValue } from "@/lib/provider-status-tabs";
import {
  isProviderAlertMuted,
  loadProviderAlertMutes,
  migrateProviderAlertMuteKeys,
  reconcileProviderAlertMutes,
  saveProviderAlertMutes,
  withProviderAlertsSeen,
  type ProviderAlertMutes,
  type ProviderAlertStates,
} from "@/lib/provider-alert-mutes";
import {
  BACKGROUND_STATUS_TAB_VALUE,
  STATUS_TAB_WIDTH_PX,
  buildHeaderChips,
  buildHeaderStatusTabs,
  chipCooldown,
  headerChipAlertStateKey,
  headerStatusFreshness,
  legacyHeaderChipMuteKeys,
  sortHeaderChipsByProviderOrder,
} from "./header-chips";
import { headerChipTileState, type HeaderTileState } from "./tile-state";
import { orderChipsActiveFirst, tileOrderParts } from "./tile-order";
import { useHeldTileOrder } from "./useHeldTileOrder";
import { poolTileOrder, useHeldPoolTileOrder } from "./usePoolTileOrder";
import { useTokenUsageByProviders } from "./useSessionTokenUsage";
import { useAccountUses } from "./useAccountUses";

/**
 * The room a scroll arrow takes over the strip's end while it shows: the 28px arrow and its inset. A strip that does
 * not hold every tile fits whole tiles between two of these, and pages so a whole tile starts just past the arrow, so
 * an arrow never sits over a tile's value (A-1125-70; "18/36/55" read "3/36/55" when a value was cut).
 */
export const STRIP_ARROW_ROOM_PX = 32;

/** What lies under each arrow's band: from the strip's edge to the nearest whole tile, 0 where no arrow shows. */
export type StripCovers = { left: number; right: number };

/** The strip track's width inside its 3px inset, and the gap between tiles. */
function stripTrackMetrics(list: HTMLElement): { inner: number; gap: number } {
  const style = getComputedStyle(list);
  return {
    inner: list.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0),
    gap: parseFloat(style.columnGap) || 0,
  };
}

export function useProviderStatus() {
  const { status: gatewayStatus } = useGatewayStatus();
  const { data: providerData, refreshing: usageRefreshing, refetch: refetchProviderUsage } = useProviderUsage();
  const { data: accounts, refetch: refetchAccounts } = useProviderAccounts();
  const { data: cooldowns, refetch: refetchCooldowns } = useProviderCooldownState();
  const { data: providerHealth, refetch: refetchProviderHealth } = useProviderHealth();
  // Poll session token counts ONLY for installed providers whose manifest declared
  // `headerChipMode: "token-count"` (Slice 6C — zero unconditional ollama/xai polling).
  const tokenCountProviderIds = useMemo(() => {
    if (!accounts?.headerChipModes) return [];
    return Object.entries(accounts.headerChipModes)
      .filter(([, mode]) => mode === "token-count")
      .map(([providerId]) => providerId);
  }, [accounts?.headerChipModes]);
  const tokenUsageByProvider = useTokenUsageByProviders(tokenCountProviderIds);
  const [open, setOpen] = useState(false);
  const [selectedTab, setSelectedTab] = useState<string | null>(null);
  const [detailsChipKey, setDetailsChipKey] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [alertMutes, setAlertMutes] = useState<ProviderAlertMutes>(loadProviderAlertMutes);
  const tabsListRef = useRef<HTMLDivElement>(null);
  // Whether the strip has been put at its start since the panel last opened (see the measure below).
  const stripStartedRef = useRef(false);
  const [tabScroll, setTabScroll] = useState({ canScrollLeft: false, canScrollRight: false });
  const [stripCovers, setStripCovers] = useState<StripCovers>({ left: 0, right: 0 });
  const [hiddenTabValues, setHiddenTabValues] = useState<string[]>([]);
  // Each tile's width when the track is too narrow for them all (null: the
  // tile class's own 96px). See fitTilesToTrack.
  const [tileBasis, setTileBasis] = useState<number | null>(null);

  // The operator's account priority order: Default Pool's flat accountOrder first
  // (D-1203: direct and `via` accounts interleaved), with legacy `providerOrder` +
  // `accountOrder` as fallback for unranked/non-pool tiles. Read when the panel
  // opens as well as on connect, and the pools after a pool write while it is
  // closed, with no extra polling, so a reorder on Accounts & Pools is reflected
  // the next time the panel opens.
  const gw = useGateway();
  const project = useProjectOptional();
  const scopeProjectId = project?.enabled && !project.allProjects ? project.scopeProjectId : undefined;
  // Fallback only when a sign-in snapshot lacks `signIn.projectIds`: read project agent membership once per project.
  const needsAgentMembershipFallback = Boolean(
    scopeProjectId &&
      (providerData?.providers ?? []).some((snap) => snap.signIn && !Array.isArray(snap.signIn.projectIds)),
  );
  const [agentMembershipState, setAgentMembershipState] = useState<{
    projectId: string | undefined;
    membership: Record<string, string[]> | null;
  }>({ projectId: undefined, membership: null });
  useEffect(() => {
    if (!needsAgentMembershipFallback || !scopeProjectId || gatewayStatus !== "connected" || !gw?.request) {
      return;
    }
    let cancelled = false;
    void listProjectMemberIds(gw, scopeProjectId, "agent").then(
      ({ entityIds, linkedEntityIds }) => {
        if (cancelled) return;
        const membership: Record<string, string[]> = Object.fromEntries(
          linkedEntityIds.map((entityId) => [entityId, []]),
        );
        for (const entityId of entityIds) membership[entityId] = [scopeProjectId];
        setAgentMembershipState({ projectId: scopeProjectId, membership });
      },
      () => {
        if (!cancelled) setAgentMembershipState({ projectId: scopeProjectId, membership: null });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [gw, gatewayStatus, needsAgentMembershipFallback, scopeProjectId]);
  const projectAgentMembership =
    needsAgentMembershipFallback && agentMembershipState.projectId === scopeProjectId
      ? agentMembershipState.membership
      : null;

  const routingApi = useRoutingApi();
  const [providerOrder, setProviderOrder] = useState<string[]>([]);
  const [defaultPoolOrder, setDefaultPoolOrder] = useState<string[]>([]);
  const [poolList, setPoolList] = useState<{ pools: AccountPool[]; defaultPoolId: string }>({ pools: [], defaultPoolId: DEFAULT_POOL_ID });
  useEffect(() => {
    if (gatewayStatus !== "connected") return;
    let cancelled = false;
    void routingApi.getTable().then(
      (table) => {
        if (!cancelled) setProviderOrder(table.providerOrder ?? []);
      },
      () => { /* routing store unavailable: keep the built-in order */ },
    );
    let newestRead = 0;
    const readPools = () => {
      const read = ++newestRead;
      void listAccountPools(gw).then(
        (result) => {
          if (cancelled || read !== newestRead) return;
          const defaultPool =
            result.pools.find((pool) => pool.isDefault || pool.id === result.defaultPoolId) ?? result.pools[0];
          setDefaultPoolOrder(result.supported ? (defaultPool?.accountOrder ?? []) : []);
          // Without its pool store the runtime names the Default Pool alone, whichever is in force.
          const readable = result.supported && !result.storeUnavailable;
          setPoolList({ pools: readable ? result.pools : [], defaultPoolId: result.defaultPoolId });
        },
        () => {
          // Pools store unavailable: the usual order stays, but no pool leads it, as an older list may not hold now.
          if (!cancelled && read === newestRead) setPoolList({ pools: [], defaultPoolId: DEFAULT_POOL_ID });
        },
      );
    };
    if (gw?.request) readPools();
    // A pool write moves this revision (gateway/accountPools.ts). Followed only while the panel is closed, so its first
    // frame has the new order and an open one doesn't move.
    const stopFollowing = gw?.request && !open ? subscribeModelCatalogRevision(readPools) : undefined;
    return () => {
      cancelled = true;
      stopFollowing?.();
    };
  }, [gw, routingApi, gatewayStatus, open]);

  const unorderedChips = useMemo(
    () =>
      buildHeaderChips({
        providers: providerData?.providers ?? [],
        accounts: accounts ?? null,
        tokenUsageByProvider,
        projectId: scopeProjectId,
        projectAgentMembership,
      }),
    [accounts, tokenUsageByProvider, providerData?.providers, scopeProjectId, projectAgentMembership],
  );
  const usualChips = useMemo(
    () => sortHeaderChipsByProviderOrder(unorderedChips, providerOrder, accounts?.accountOrder, defaultPoolOrder),
    [unorderedChips, providerOrder, accounts?.accountOrder, defaultPoolOrder],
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
            chipCooldown(cooldowns, chip, nowTick),
            chip.profileId ? (healthIssues[chip.profileId] ?? null) : null,
          ),
        ]),
      ),
    [usualChips, cooldowns, healthIssues, nowTick],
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
  // Ahead of all others, the accounts of the pool in force: the chat's on screen, else the project's.
  const chatPool = useChatPoolOnScreen();
  const projects = project?.projects;
  const livePoolOrder = useMemo(
    () => poolTileOrder({ ...poolList, chat: chatPool, projectId: scopeProjectId, projects: projects ?? [] }),
    [poolList, chatPool, scopeProjectId, projects],
  );
  const poolOrder = useHeldPoolTileOrder(livePoolOrder, open);
  const chips = useMemo(() => orderChipsActiveFirst(usualChips, tileParts, poolOrder), [usualChips, tileParts, poolOrder]);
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
            chipCooldown(cooldowns, chip, nowTick),
            chip.profileId ? (healthIssues[chip.profileId] ?? null) : null,
          ),
        ]),
      ),
    [chips, cooldowns, healthIssues, nowTick],
  );
  const legacyMuteKeys = useMemo(() => legacyHeaderChipMuteKeys(chips), [chips]);
  const effectiveAlertMutes = useMemo(
    () => migrateProviderAlertMuteKeys(alertMutes, legacyMuteKeys),
    [alertMutes, legacyMuteKeys],
  );
  const updateAlertMutes = useCallback(
    (updater: SetStateAction<ProviderAlertMutes>) => {
      setAlertMutes((current) => {
        const migrated = migrateProviderAlertMuteKeys(current, legacyMuteKeys);
        return typeof updater === "function" ? updater(migrated) : updater;
      });
    },
    [legacyMuteKeys],
  );
  const { alertCount, mutedAlertCount, activeAlertKeys } = useMemo(() => {
    let active = 0;
    let muted = 0;
    const nextActiveAlertKeys: string[] = [];
    for (const chip of chips) {
      const stateKey = alertStates[chip.key] ?? null;
      if (!stateKey) continue;
      if (isProviderAlertMuted(effectiveAlertMutes, chip.key, stateKey)) muted += 1;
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
  }, [effectiveAlertMutes, alertStates, chips]);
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
  const anyCooldown = chips.some((chip) => chipCooldown(cooldowns, chip, nowTick));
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
      reconcileProviderAlertMutes(
        migrateProviderAlertMuteKeys(current, legacyMuteKeys),
        alertStates,
        providerAlertsReady,
      ),
    );
  }, [alertStates, legacyMuteKeys, providerAlertsReady]);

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
    // Each arrow's band reaches from the strip's edge to the nearest tile shown whole, at least the arrow's own room:
    // whatever part of a tile lies there is under the band, never beside the arrow.
    const tiles = Array.from(list.querySelectorAll<HTMLElement>("[data-status-tab-value]"), (item) => item.getBoundingClientRect());
    const whole = tiles.filter((bounds) => bounds.left >= viewport.left - 0.5 && bounds.right <= viewport.right + 0.5);
    const covers: StripCovers = {
      // Whole pixels, rounded towards the band, so no sliver of a tile shows at its edge.
      left: next.canScrollLeft ? Math.max(STRIP_ARROW_ROOM_PX, Math.ceil((whole[0]?.left ?? viewport.left) - viewport.left - 0.01)) : 0,
      right: next.canScrollRight ? Math.max(STRIP_ARROW_ROOM_PX, Math.ceil(viewport.right - (whole.at(-1)?.right ?? viewport.right) - 0.01)) : 0,
    };
    setStripCovers((current) => (current.left === covers.left && current.right === covers.right ? current : covers));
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
    // A strip that cannot hold every tile shows its arrows over its ends: its whole tiles fit between them.
    // Named tiles widen to fit their label without truncating, so measure each wide tile's intrinsic row width
    // (glyph + name + mark + 20px horizontal padding) rather than assuming every tile is 96px.
    const tileEls = Array.from(list.querySelectorAll<HTMLElement>("[data-status-tab-value]"));
    const count = tileEls.length;
    const minNeeded =
      tileEls.reduce((sum, el) => {
        if (el.dataset.tileWide === "true") {
          const rowWidth = el.firstElementChild?.getBoundingClientRect().width ?? 0;
          return sum + Math.max(STATUS_TAB_WIDTH_PX, Math.ceil(rowWidth) + 20);
        }
        return sum + STATUS_TAB_WIDTH_PX;
      }, 0) +
      Math.max(0, count - 1) * gap;
    const holdsAll = minNeeded <= inner + 1;
    const room = holdsAll ? inner : inner - 2 * STRIP_ARROW_ROOM_PX;
    const perPage = Math.max(1, Math.floor((room + gap + 1) / (STATUS_TAB_WIDTH_PX + gap)));
    const next = Math.max(STATUS_TAB_WIDTH_PX, (room - (perPage - 1) * gap) / perPage);
    setTileBasis((current) => (current !== null && Math.abs(current - next) < 0.25 ? current : next));
  }, []);

  useEffect(() => {
    if (!open) return;
    const list = tabsListRef.current;
    if (!list) return;

    const measure = () => {
      fitTilesToTrack();
      // The strip opens at its start, the first tile at the far left, whichever tile is selected (Frank,
      // 25 Nov 2026: "always start with the item on the far left ... it's often stuck to the current warning
      // messaged provider"). Once per open, after the popover's focus has landed on the selected tile, which would
      // otherwise have scrolled it into view; a scroll the operator makes after that stays.
      if (!stripStartedRef.current) {
        stripStartedRef.current = true;
        list.scrollLeft = 0;
      }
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

  // The arrows page by the whole tiles on show: forward, the first tile not wholly shown comes to start just past the
  // left arrow; back, the page before it does, or the strip's start.
  const scrollTabs = useCallback((direction: -1 | 1) => {
    const list = tabsListRef.current;
    if (!list) return;
    const box = list.getBoundingClientRect();
    const tiles = Array.from(list.querySelectorAll<HTMLElement>("[data-status-tab-value]"), (item) => item.getBoundingClientRect());
    const shown = tiles
      .map((bounds, index) => ({ bounds, index }))
      .filter(({ bounds }) => bounds.left >= box.left - 0.5 && bounds.right <= box.right + 0.5);
    if (shown.length === 0) return;
    const first = shown[0]!.index;
    const last = shown.at(-1)!.index;
    const target = direction === 1 ? Math.min(tiles.length - 1, last + 1) : Math.max(0, first - shown.length);
    const left = target === 0 ? 0 : list.scrollLeft + (tiles[target]!.left - box.left) - STRIP_ARROW_ROOM_PX;
    list.scrollTo({ left, behavior: "smooth" });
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
  // Background services out of view counts as hidden too: the menu then shows whenever the strip has tiles out of
  // view, so the strip keeps one width as it scrolls. When the menu came only for hidden accounts, it appeared at the
  // first scroll on a strip whose only hidden tile was Background, and the strip narrowed under the operator.
  const backgroundHidden = hiddenTabValues.includes(BACKGROUND_STATUS_TAB_VALUE);
  const tileStyle = tileBasis === null ? undefined : { flexBasis: tileBasis };
  const refreshLocalProviderStatus = useCallback(() => {
    refetchCooldowns();
    refetchProviderHealth();
    refetchAccounts();
  }, [refetchCooldowns, refetchProviderHealth, refetchAccounts]);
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
      stripStartedRef.current = false;
      return;
    }
    holdTileOrder();
    refreshLocalProviderStatus();
    const firstDegradedTab = firstDegradedProviderTabValue(tabs, alertStates);
    // The account with a warning is still the one shown, but the strip is not scrolled to it: it opens at its start.
    if (firstDegradedTab) setSelectedTab(firstDegradedTab);
    acknowledgeProviderAlerts();
    setAlertMutes((current) =>
      withProviderAlertsSeen(migrateProviderAlertMuteKeys(current, legacyMuteKeys), alertStates),
    );
  }, [
    acknowledgeProviderAlerts,
    alertStates,
    holdTileOrder,
    legacyMuteKeys,
    refreshLocalProviderStatus,
    releaseTileOrder,
    tabs,
  ]);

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

  return {
    open,
    setOpen,
    handleOpenChange,
    accounts,
    chips,
    tabs,
    activeTab,
    setSelectedTab,
    alertStates,
    alertMutes: effectiveAlertMutes,
    setAlertMutes: updateAlertMutes,
    tileStates,
    nowTick,
    tileBasis,
    tileStyle,
    tabsListRef,
    tabScroll,
    stripCovers,
    updateTabScroll,
    scrollTabs,
    hiddenTabs,
    backgroundHidden,
    selectStatusTab,
    backgroundClients,
    cooldowns,
    healthIssues,
    usesFor,
    refreshLocalProviderStatus,
    refreshProviderPanel,
    refreshInFlight,
    panelFreshness,
    detailsChip,
    detailsChipKey,
    setDetailsChipKey,
    alertCount,
    mutedAlertCount,
    hasProviderAlert,
    shouldAnimateProviderAlert,
    providerAttentionKey,
    triggerLabel,
    triggerTitle,
  };
}

export type ProviderStatus = ReturnType<typeof useProviderStatus>;
