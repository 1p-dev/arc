/**
 * The provider status panel (private-repo/1p/plans/ui-shell/ B61; redrawn 2026-11-14): the strip of tiles, the
 * selected account's detail and the footer with its freshness, its refresh and "Manage accounts". Drawn from the
 * state `useProviderStatus` holds, wherever it opens: below the desktop corner's segment (ProviderStatusIndicator)
 * or in the phone's bell sheet, in the sheet's place (mobile/BellSheet; mobile shell section 04). `onDismiss` closes
 * whichever surface it is on, before a link it follows or the account window it opens.
 */
import { ChevronLeft, ChevronRight, VolumeX, Volume2, MoreVertical, RefreshCw } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ConnectedProviderDetailModal } from "@/components/provider-detail/ConnectedProviderDetailModal";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { PassthroughIndicatorView, PassthroughTabLabel } from "@/components/PassthroughIndicator";
import { providerStatusTabClassName } from "@/lib/provider-status-tabs";
import { formatPoolPlanLabel } from "@/lib/accountPoolDisplay";
import { providerDisplayName } from "@/lib/provider-display";
import {
  getProviderAlertMuteMode,
  withProviderAlertMute,
  withProviderAlertMuteForever,
  withoutProviderAlertMute,
} from "@/lib/provider-alert-mutes";
import { cn } from "@/lib/utils";
import { ShellTouchReach } from "../corner-segments";
import { BACKGROUND_STATUS_TAB_VALUE, chipCooldown, headerChipProviderId } from "./header-chips";
import { tileStateWords, tileValueText } from "./tile-state";
import { ProviderStatusGlyph, ProviderStatusTileFace } from "./StatusTileFace";
import { AccountStatusDetail } from "./AccountStatusDetail";
import { accountHasDetails, planTierLabel, providerPanelLabel } from "./account-plan";
import { STRIP_ARROW_ROOM_PX, type ProviderStatus } from "./useProviderStatus";

/** The strip's scroll arrows and More (B61): bare round buttons on the popover,
 *  outside the track. Hover is the Active tone in dark, where the hover tone is
 *  the popover's own colour; disabled changes colour, never opacity. 32px,
 *  reaching 44px on a touch screen through ShellTouchReach. */
const STRIP_EDGE_BUTTON_CLASS =
  "relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors "
  + "hover:bg-accent hover:text-foreground dark:hover:bg-sidebar-primary disabled:pointer-events-none disabled:text-input "
  + "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-popover";
/**
 * The strip's scroll arrows: laid over the track's ends rather than beside it, so they take none of the tiles' room
 * (Frank, 25 Nov 2026: "move the left / right icons over the space used for the buttons of the providers (ie, so
 * they're not taking up space)"), and drawn only when the strip can scroll that way, so the first tile is whole at the
 * start. They wear the shell's floating surface (`.shell-float`: the card tone on the raised shadow tier), the one the
 * header's round controls wear, so they stand off the tile under them in either theme.
 */
/**
 * Under each arrow, a band in the track's own tone from the strip's edge to the nearest whole tile (`stripCovers`), so
 * the part of a tile that lies there is hidden, never shown cut beside the arrow. The track is the same tone, so the
 * band reads as track, not as a new surface.
 */
const STRIP_BAND_CLASS = "absolute inset-y-0 z-10 bg-sidebar";
const STRIP_ARROW_CLASS =
  "shell-float absolute top-1/2 z-10 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center text-muted-foreground "
  + "transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function ProviderStatusPanel({ status, onDismiss }: { status: ProviderStatus; onDismiss: () => void }) {
  const navigate = useNavigate();
  const {
    tabs,
    activeTab,
    setSelectedTab,
    alertStates,
    alertMutes,
    setAlertMutes,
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
    setDetailsChipKey,
  } = status;
  return (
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
          never stops with a value cut through its digits. The scroll
          arrows lie over the track's ends (STRIP_ARROW_CLASS). */}
      <div className="shrink-0 px-2 pt-2">
        <div className="flex items-center gap-0.5">
          <div className="relative min-w-0 flex-1">
            <TabsList
              ref={tabsListRef}
              onScroll={updateTabScroll}
              variant={null}
              className="w-full min-w-0 snap-x snap-mandatory justify-start gap-0.5 rounded-[12px] bg-sidebar p-[3px]"
              // On a strip that scrolls, a scroll comes to rest with a whole tile just past the left arrow's room, never
              // under the arrow. Held for the whole scroll, not switched as the arrow appears, so the snap that ends
              // the first page already knows it; at the start the strip cannot scroll left of 0, so the first tile
              // still sits at the edge.
              style={{
                scrollPaddingLeft: tabScroll.canScrollLeft || tabScroll.canScrollRight ? STRIP_ARROW_ROOM_PX : 3,
                scrollPaddingRight: 3,
              }}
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
                const viaRouter = tab.chip.viaLabel;
                const isDirectAccount = Boolean(
                  !viaRouter && (tab.chip.profileId || tab.chip.account) && !tab.chip.provider?.signIn,
                );
                const chipFamily = typeof tab.chip.family === "string" ? tab.chip.family.trim() : "";
                const accessibleIdentity = [
                  tab.label,
                  chipFamily && !tab.label.toLowerCase().startsWith(chipFamily.toLowerCase()) ? chipFamily : undefined,
                  viaRouter ? `via ${viaRouter}` : isDirectAccount ? "Direct" : undefined,
                ]
                  .filter((part): part is string => Boolean(part))
                  .join(" · ");
                return (
                  <TabsTrigger
                    key={tab.value}
                    value={tab.value}
                    variant={null}
                    data-status-tab-value={tab.value}
                    data-tile-state={tileState.kind}
                    data-tile-wide={tab.hasCustomName ? "true" : undefined}
                    style={
                      tileBasis === null
                        ? undefined
                        : tab.hasCustomName
                          ? { minWidth: tileBasis, flexBasis: "auto" }
                          : tileStyle
                    }
                    aria-label={`${accessibleIdentity}, ${tileStateWords(tileState, nowTick)}${
                      tabMuteMode === "forever"
                        ? ", alerts muted"
                        : tabMuteMode === "state"
                          ? ", alert seen"
                          : ""
                    }`}
                    title={tab.title}
                    className={providerStatusTabClassName({
                      degraded: tabAlertState !== null,
                      selected,
                      wide: Boolean(tab.hasCustomName),
                    })}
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
            {tabScroll.canScrollLeft && (
              <div className={cn(STRIP_BAND_CLASS, "left-0 rounded-l-[12px]")} style={{ width: stripCovers.left }}>
                <button
                  type="button"
                  onClick={() => scrollTabs(-1)}
                  className={cn(STRIP_ARROW_CLASS, "left-1")}
                  aria-label="Scroll status tabs left"
                  title="Scroll tabs left"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden />
                  <ShellTouchReach />
                </button>
              </div>
            )}
            {tabScroll.canScrollRight && (
              <div className={cn(STRIP_BAND_CLASS, "right-0 rounded-r-[12px]")} style={{ width: stripCovers.right }}>
                <button
                  type="button"
                  onClick={() => scrollTabs(1)}
                  className={cn(STRIP_ARROW_CLASS, "right-1")}
                  aria-label="Scroll status tabs right"
                  title="Scroll tabs right"
                >
                  <ChevronRight className="h-4 w-4" aria-hidden />
                  <ShellTouchReach />
                </button>
              </div>
            )}
          </div>
          {(hiddenTabs.length > 0 || backgroundHidden) && (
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
                  const viaRouter = tab.chip.viaLabel;
                  return (
                    <DropdownMenuItem
                      key={tab.value}
                      onSelect={() => selectStatusTab(tab.value)}
                      className="gap-[9px]"
                    >
                      <ProviderStatusGlyph
                        family={tab.chip.family}
                        providerId={tab.chip.provider?.provider ?? headerChipProviderId(tab.chip)}
                        usageKind={tab.chip.provider?.usageKind ?? tab.chip.usageKind}
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {tab.label}
                        {viaRouter ? (
                          <>
                            {" "}
                            <span className="ml-1 text-xs text-muted-foreground">
                              Through {viaRouter}
                            </span>
                          </>
                        ) : !tab.chip.provider?.signIn && (tab.chip.profileId || tab.chip.account) ? (
                          <>
                            {" "}
                            <span className="ml-1 text-xs text-muted-foreground">
                              Direct
                            </span>
                          </>
                        ) : null}
                      </span>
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
                {backgroundHidden && (
                  <DropdownMenuItem onSelect={() => selectStatusTab(BACKGROUND_STATUS_TAB_VALUE)} className="gap-[9px]">
                    <span className="min-w-0 flex-1 truncate">Background services</span>
                  </DropdownMenuItem>
                )}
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
                cooled={chipCooldown(cooldowns, tab.chip, nowTick)}
                healthIssue={
                  tab.chip.profileId ? (healthIssues[tab.chip.profileId] ?? null) : null
                }
                alertStateKey={tabAlertState}
                muteMode={getProviderAlertMuteMode(alertMutes, tab.chip.key, tabAlertState)}
                uses={usesFor(tab.chip.profileId)}
                now={nowTick}
                onClose={onDismiss}
                onOpenDetails={() => {
                  onDismiss();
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
              onDismiss();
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
          onClick={onDismiss}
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
  );
}

/** The account window a tile's detail opens, kept outside the panel's surface so it outlives the panel closing. */
export function ProviderStatusDetails({ status }: { status: ProviderStatus }) {
  const {
    detailsChip,
    detailsChipKey,
    setDetailsChipKey,
    usesFor,
    cooldowns,
    healthIssues,
    nowTick,
    refreshLocalProviderStatus,
  } = status;
  if (!detailsChip || !accountHasDetails(detailsChip.account)) return null;
  const profileId = detailsChip.account.profileId;
  const title = providerPanelLabel(
    detailsChip.provider?.displayName?.trim() ||
      detailsChip.family ||
      providerDisplayName(detailsChip.account.provider),
  );
  const readPlan = formatPoolPlanLabel(detailsChip.account, detailsChip.provider?.plan);
  const planTier =
    planTierLabel(detailsChip.account) ??
    (readPlan ? planTierLabel({ ...detailsChip.account, planLabel: readPlan }) : undefined);
  if (!profileId) {
    return (
      <ProviderDetailModal
        open={Boolean(detailsChipKey)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDetailsChipKey(null);
        }}
        providerId={detailsChip.account.provider}
        account={detailsChip.account}
        title={title}
        planTier={planTier}
        viaLabel={detailsChip.viaLabel}
        uses={usesFor(detailsChip.profileId)}
      />
    );
  }
  return (
    <ConnectedProviderDetailModal
      open={Boolean(detailsChipKey)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setDetailsChipKey(null);
      }}
      providerId={detailsChip.account.provider}
      profileId={profileId}
      account={detailsChip.account}
      title={title}
      planTier={planTier}
      fallbackUses={usesFor(detailsChip.profileId)}
      cooldown={chipCooldown(cooldowns, detailsChip, nowTick)}
      healthIssue={healthIssues[profileId] ?? null}
      usageSnapshot={detailsChip.provider}
      nowMs={nowTick}
      onChanged={refreshLocalProviderStatus}
    />
  );
}
