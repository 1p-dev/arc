import { useCallback, useEffect, useMemo, useRef, type MouseEvent, type ReactNode, type Ref } from "react";
import { Plus, Settings } from "lucide-react";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { DRAWER_ROW } from "@/components/sidebar/drawer-rows";
import { cn } from "@/lib/utils";
import { appRailLitKey } from "./app-rail-entries";
import { RAIL_GAP, RAIL_NUB_PADDING, RAIL_STEP_PX, RAIL_STRIP_PX, RAIL_TILE_STYLE, RAIL_WIDTHS, railMenuAlign, railMenuSideOffset } from "./app-rail-measures";
import { canMoveEntry, type AppRailChange } from "./app-rail-order";
import { appRailEntryKey, type AppRailEntry, type AppRailGroups, type AppRailPresentation, type AppRailZone } from "./app-rail-types";
import { AppRailItem } from "./AppRailItem";
import { AppRailScroller, type AppRailScrollerMode } from "./AppRailScroller";
import { AppRailTile, RailLabelScope, type AppRailTileProps } from "./AppRailTile";
import { useWatchLastInput } from "./last-input";
import { useRailHold } from "./rail-hold";
import { useRailDrag } from "./useRailDrag";
import { useRailRoom, type RailScrolls } from "./useRailRoom";

const NO_ACTIONS: RowAction[] = [];
const PLUS: AppRailTileProps["entry"] = {
  name: "Add",
  look: { kind: "picture", source: { kind: "icon", icon: Plus }, seed: "add", fallbackIcon: Plus, iconTone: "muted" },
  current: false,
  here: false,
};

export interface AppRailProps {
  groups: AppRailGroups;
  /** False while what the entries are made from is still being read: nothing is held under the pointer till then. */
  loaded?: boolean;
  presentation?: AppRailPresentation;
  /** The brand logo fixed at the top of the strip. */
  logo?: ReactNode;
  /** The fixed project entry directly under the logo. Null when projects are switched off or still loading. */
  project?: AppRailEntry | null;
  /** Reserve the project entry's height while projects load, until it is known that projects are off. */
  projectPending?: boolean;
  /** Whether the Projects panel opened from the fixed project entry is currently open. */
  projectOpen?: boolean;
  /** Ref attached to the fixed project entry button for focus return and outside-press exclusion. */
  projectRef?: Ref<HTMLElement>;
  /** Opens or closes the Projects panel. */
  onProjectPress?: () => void;
  /** Id of the panel or sheet currently open ("projects", "settings", "account"). */
  activePanel?: string | null;
  /** Whether the Settings panel or sheet opened from the fixed cog is currently open. */
  settingsOpen?: boolean;
  /** Ref attached to the fixed Settings cog button for focus return and outside-press exclusion. */
  settingsRef?: Ref<HTMLElement>;
  /** Opens or closes the Settings panel or sheet. */
  onSettingsPress?: () => void;
  /** A press on an entry. */
  onPress: (entry: AppRailEntry, event?: MouseEvent<HTMLElement>) => void;
  /** What a right-click or a long press on an entry offers. */
  actionsFor?: (entry: AppRailEntry) => RowAction[];
  /** An entry dragged to a new place in either zone. Without it nothing can be dragged. */
  onMove?: (change: AppRailChange) => void;
  /** What the plus offers. With nothing to offer there is no plus. */
  plusItems?: RowAction[];
  /** The person's card, last at the foot: an `AppRailTile` inside whatever it opens. */
  card?: ReactNode;
}

/** The rail's two scrollers: outer (everything between project entry and card) and inner (top zone). */
const MODES: Record<RailScrolls, [AppRailScrollerMode, AppRailScrollerMode]> = {
  top: ["holds", "scrolls"],
  all: ["scrolls", "lies"],
};

/**
 * The app rail: the strip at the far left with two zones separated by empty room (no divider). Top holds Chats, Inbox,
 * added entries and the plus; bottom holds entries placed there (Dashboard by default), Settings, Trash while non-empty,
 * and his picture at the foot. Too many icons scroll the top zone under a whole bottom zone; in a window too low for
 * that, everything between the project entry and his picture scrolls while his picture stays at the foot.
 *
 * It holds no state of the app: entries, counts and what a press does all come from outside.
 */
export function AppRail({
  groups,
  loaded = true,
  presentation = "desktop",
  logo,
  project = null,
  projectPending = false,
  projectOpen = false,
  projectRef,
  onProjectPress,
  activePanel = null,
  settingsOpen = false,
  settingsRef,
  onSettingsPress,
  onPress,
  actionsFor,
  onMove,
  plusItems = NO_ACTIONS,
  card,
}: AppRailProps) {
  const drawer = presentation === "drawer";
  const navRef = useRef<HTMLElement>(null);
  const topScrollerRef = useRef<HTMLDivElement>(null);
  const topListRef = useRef<HTMLUListElement>(null);
  const liveMovable = useMemo(
    () => ({
      top: groups.top.filter(canMoveEntry),
      bottom: groups.bottom.filter(canMoveEntry),
    }),
    [groups.bottom, groups.top],
  );
  const bottomFixed = useMemo(() => groups.bottom.filter((entry) => !canMoveEntry(entry)), [groups.bottom]);
  const held = useRailHold(navRef, liveMovable, !drawer, loaded);
  const handleMove = onMove
    ? (change: AppRailChange) => {
        held.flush();
        onMove(change);
      }
    : undefined;
  const { scrolls, roomRef, topRef, bottomRef } = useRailRoom(presentation);
  const dragRefs = useMemo(
    () => ({ navRef, roomRef, topScrollerRef, topListRef, bottomListRef: bottomRef }),
    [bottomRef, roomRef],
  );
  const heldGroups = useMemo<AppRailGroups>(
    () => ({ top: held.top, bottom: [...held.bottom, ...bottomFixed] }),
    [bottomFixed, held.bottom, held.top],
  );
  const drag = useRailDrag(heldGroups, dragRefs, handleMove, presentation);
  // For the lists its entries open (AppRailPicker).
  useWatchLastInput();

  // Keep focus on an entry moved from its menu, including when it moves across zones (which remounts its DOM node).
  const menuSourceRef = useRef<{ key: string; zone: AppRailZone; index: number } | null>(null);
  const clearMenuTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearMenuTimer = useCallback(() => {
    if (clearMenuTimerRef.current !== null) {
      clearTimeout(clearMenuTimerRef.current);
      clearMenuTimerRef.current = null;
    }
  }, []);
  const handleMenuOpenChange = useCallback(
    (key: string, zone: AppRailZone, index: number) => (open: boolean) => {
      clearMenuTimer();
      if (open) {
        menuSourceRef.current = { key, zone, index };
      } else if (menuSourceRef.current?.key === key) {
        clearMenuTimerRef.current = setTimeout(() => {
          clearMenuTimerRef.current = null;
          if (menuSourceRef.current?.key === key) menuSourceRef.current = null;
        }, 0);
      }
    },
    [clearMenuTimer],
  );
  useEffect(() => clearMenuTimer, [clearMenuTimer]);
  useEffect(() => {
    const moved = menuSourceRef.current;
    if (!moved) return;
    const topIndex = held.top.findIndex((entry) => appRailEntryKey(entry) === moved.key);
    const bottomIndex = topIndex >= 0 ? -1 : held.bottom.findIndex((entry) => appRailEntryKey(entry) === moved.key);
    if (topIndex < 0 && bottomIndex < 0) return;
    const nextZone: AppRailZone = topIndex >= 0 ? "top" : "bottom";
    if (nextZone === moved.zone && (topIndex >= 0 ? topIndex : bottomIndex) === moved.index) return;
    menuSourceRef.current = null;
    clearMenuTimer();
    const places = navRef.current?.querySelectorAll<HTMLElement>("[data-app-rail-entry]");
    const target = places && [...places].find((el) => el.dataset.appRailEntry === moved.key)?.querySelector<HTMLElement>("a, button");
    target?.focus();
  }, [clearMenuTimer, held.bottom, held.top]);

  const [whole, topMode] = MODES[scrolls];
  const gap = RAIL_GAP[presentation];
  const showProjectPlaceholder = !project && projectPending;
  const litKey = appRailLitKey(heldGroups, { project, activePanel });

  const items = (entries: AppRailEntry[], zone: AppRailZone) =>
    entries.map((entry, index) => {
      const key = appRailEntryKey(entry);
      return (
        <AppRailItem
          key={key}
          entry={{
            ...entry,
            lit: key === litKey,
          }}
          presentation={presentation}
          actions={actionsFor?.(entry) ?? NO_ACTIONS}
          onPress={onPress}
          onMenuOpenChange={canMoveEntry(entry) ? handleMenuOpenChange(key, zone, index) : undefined}
          place={{ ...drag.dragProps(entry, zone), ...drag.placeProps(key) }}
        />
      );
    });

  const nav = (
    <nav
      ref={navRef}
      aria-label="Main"
      data-app-rail={presentation}
      className={cn(
        "relative flex h-full shrink-0 select-none flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground pl-px pt-2.5",
        // Both strips include their 1px right hairline (63px desktop, 67px drawer). Balancing it with 1px on the left
        // keeps the inner box even (62px desktop -> 44px entries at 10..54 and 36px pictures at 14..50; 66px drawer ->
        // 64px entries at 2..66 and 36px pictures at 16..52), all on whole pixels. 10px top padding puts the 36px logo
        // at y=14..50 on both desktop and phone.
      )}
      style={{ width: RAIL_STRIP_PX[presentation] }}
    >
      {logo || project || showProjectPlaceholder ? (
        <div data-app-rail-head="" className={cn("flex shrink-0 flex-col", drawer ? "pb-1" : "pb-2.5", gap)}>
          {logo}
          {project ? (
            <div data-app-rail-project="" data-app-rail-entry={appRailEntryKey(project)} data-app-rail-here="">
              <AppRailTile
                ref={projectRef}
                data-sidebar-panel-trigger=""
                entry={{ ...project, lit: appRailEntryKey(project) === litKey }}
                presentation={presentation}
                aria-haspopup="dialog"
                aria-expanded={projectOpen}
                onClick={(event) => {
                  event.preventDefault();
                  onProjectPress?.();
                }}
              />
            </div>
          ) : showProjectPlaceholder ? (
            <div
              aria-hidden="true"
              data-app-rail-project-placeholder=""
              className={cn("mx-auto shrink-0", RAIL_WIDTHS[presentation].tile)}
              style={RAIL_TILE_STYLE[presentation]}
            />
          ) : null}
        </div>
      ) : null}
      <AppRailScroller mode={whole} boxRef={roomRef} className={gap}>
        <AppRailScroller
          mode={topMode}
          scrollerRef={topScrollerRef}
          contentRef={topRef}
          boxStyle={drag.bottomGrowing ? { clipPath: `inset(0 0 ${RAIL_STEP_PX[presentation]}px 0)` } : undefined}
        >
          <ul ref={topListRef} data-app-rail-zone="top" className={cn("flex flex-col", gap)}>
            {items(held.top, "top")}
            {plusItems.length > 0 ? (
              <li
                data-app-rail-plus-slot=""
                style={drag.plusStyle}
                className={drag.dragging ? "transition-transform duration-150 motion-reduce:transition-none" : undefined}
              >
                <RowActionsDropdown
                  items={plusItems}
                  side="right"
                  sideOffset={railMenuSideOffset(presentation)}
                  align={railMenuAlign(plusItems)}
                  arrow
                  arrowPadding={RAIL_NUB_PADDING}
                  contentClassName="w-52"
                  rowClassName={drawer ? DRAWER_ROW : undefined}
                  trigger={<AppRailTile entry={PLUS} presentation={presentation} data-app-rail-plus />}
                />
              </li>
            ) : null}
          </ul>
        </AppRailScroller>
        <ul ref={bottomRef} data-app-rail-zone="bottom" className={cn("flex shrink-0 flex-col", gap, !card && "pb-2")}>
          {items(held.bottom, "bottom")}
          <li data-app-rail-settings="" data-app-rail-entry="builtin:settings">
            <AppRailTile
              ref={settingsRef}
              data-sidebar-panel-trigger=""
              entry={{
                name: "Settings",
                look: { kind: "glyph", icon: Settings },
                current: false,
                here: false,
                lit: litKey === "builtin:settings",
              }}
              presentation={presentation}
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              onClick={(event) => {
                event.preventDefault();
                onSettingsPress?.();
              }}
            />
          </li>
          {items(bottomFixed, "bottom")}
        </ul>
      </AppRailScroller>
      {card ? (
        <div data-app-rail-card="" className={cn("shrink-0 pb-2", drawer ? "pt-1" : "pt-2.5")}>
          {card}
        </div>
      ) : null}
      {drag.overlay ? (
        <div
          aria-hidden="true"
          data-app-rail-drag-overlay=""
          className="pointer-events-none absolute inset-x-0 z-30 pl-px"
          style={{ top: drag.overlay.top }}
        >
          <div className="group/entry" data-lifted="">
            <AppRailTile
              entry={{ ...drag.overlay.entry, lit: appRailEntryKey(drag.overlay.entry) === litKey }}
              presentation={presentation}
              tabIndex={-1}
            />
          </div>
        </div>
      ) : null}
    </nav>
  );

  return drawer ? nav : <RailLabelScope suppressed={drag.dragging}>{nav}</RailLabelScope>;
}
