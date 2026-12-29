import { useRef, type MouseEvent, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { DRAWER_ROW } from "@/components/sidebar/drawer-rows";
import { cn } from "@/lib/utils";
import { appRailLitKey } from "./app-rail-entries";
import { appRailEntryKey, type AppRailEntry, type AppRailGroups, type AppRailPage, type AppRailPresentation } from "./app-rail-types";
import type { AppRailChange } from "./app-rail-order";
import { AppRailItem } from "./AppRailItem";
import type { AppRailSwitcher } from "./AppRailProjectTile";
import { RAIL_GAP, RAIL_NUB_PADDING, RAIL_STEP_PX, RAIL_STRIP_PX, railMenuAlign, railMenuSideOffset } from "./app-rail-measures";
import { AppRailScroller, type AppRailScrollerMode } from "./AppRailScroller";
import { AppRailTile, type AppRailTileProps } from "./AppRailTile";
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
  /**
   * In the drawer, the `ref` of the entry whose pages stand in the list beside the rail. It is the filled one then,
   * whichever page is open behind the drawer.
   */
  listed?: string;
  /**
   * True after the person clicked a project or All while on a chat, so that project or All is the one lit entry until
   * they open a chat or leave for a page.
   */
  preferProject?: boolean;
  /** A press on an entry. In the drawer that includes an entry with pages under it. A key on such an entry has no event. */
  onPress: (entry: AppRailEntry, event?: MouseEvent<HTMLElement>) => void;
  /** A press on a page in an entry's small menu. */
  onOpenPage: (page: AppRailPage) => void;
  /** What a right-click or a long press on an entry offers. */
  actionsFor?: (entry: AppRailEntry) => RowAction[];
  /**
   * On the desktop: the list a press on All opens while already on all projects. Without it that press does what
   * `onPress` does. The drawer has the project selector beside the rail.
   */
  switcher?: AppRailSwitcher;
  /** An entry dragged to a new place in its group. Without it nothing can be dragged. */
  onMove?: (change: AppRailChange) => void;
  /** What the plus offers. With nothing to offer there is no plus. */
  plusItems?: RowAction[];
  /** The person's card, last at the foot: an `AppRailTile` inside whatever it opens. */
  card?: ReactNode;
}

function Divider() {
  return <div aria-hidden="true" className="mx-auto my-1.5 h-px w-8 shrink-0 bg-sidebar-border" />;
}

/** The rail's parts, each inside the one before: all of it, the top with the middle, the middle. */
const MODES: Record<RailScrolls, [AppRailScrollerMode, AppRailScrollerMode, AppRailScrollerMode]> = {
  middle: ["holds", "holds", "scrolls"],
  "top-and-middle": ["holds", "scrolls", "lies"],
  all: ["scrolls", "lies", "lies"],
};

/**
 * The app rail: the strip at the far left, its entries in three groups, every one of them the same height. The top and
 * the foot stay where they are, and the middle scrolls between them. In a low window the top scrolls with the middle,
 * so that the foot, with the person's card, is always whole (`useRailRoom`). On the desktop the room above the first
 * entry belongs to the sidebar icon, which the frame lays over it, so nothing scrolls there. Every entry is a tab stop,
 * top to bottom.
 *
 * It holds no state of the app: entries, counts and what a press does all come from outside.
 */
export function AppRail({
  groups,
  loaded = true,
  presentation = "desktop",
  listed,
  preferProject = false,
  onPress,
  onOpenPage,
  actionsFor,
  switcher,
  onMove,
  plusItems = NO_ACTIONS,
  card,
}: AppRailProps) {
  const drawer = presentation === "drawer";
  const navRef = useRef<HTMLElement>(null);
  const middleHold = useRailHold(navRef, groups.middle, !drawer, loaded);
  const handleMove = onMove
    ? (change: AppRailChange) => {
        middleHold.flush();
        onMove(change);
      }
    : undefined;
  const drag = useRailDrag(handleMove);
  // For the lists its entries open (AppRailPicker).
  useWatchLastInput();
  const { scrolls, roomRef, topRef, middleRef, footRef } = useRailRoom();
  const [whole, upper, middle] = MODES[scrolls];
  const middleEntries = middleHold.entries;
  const isAll = (entry: AppRailEntry) => entry.kind === "builtin" && entry.ref === "all";
  const allIndex = middle === "scrolls" ? middleEntries.findIndex(isAll) : -1;
  const stickyAtPx = allIndex >= 0 ? allIndex * RAIL_STEP_PX : undefined;
  const here = middleEntries.find((entry) => entry.here);
  const litKey = appRailLitKey(groups, { listed, preferProject });
  const items = (entries: AppRailEntry[], stickyAll = false) =>
    entries.map((entry) => {
      const key = appRailEntryKey(entry);
      return (
        <AppRailItem
          key={key}
          entry={{
            ...(listed ? { ...entry, current: entry.kind === "builtin" && entry.ref === listed } : entry),
            lit: key === litKey,
          }}
          presentation={presentation}
          actions={actionsFor?.(entry) ?? NO_ACTIONS}
          onPress={onPress}
          onOpenPage={onOpenPage}
          switcher={switcher}
          sticky={stickyAll && isAll(entry)}
          place={{ ...drag.dragProps(entry, entries), ...drag.placeProps(key) }}
        />
      );
    });

  return (
    <nav
      ref={navRef}
      aria-label="Main"
      data-app-rail={presentation}
      className={cn(
        "flex h-full shrink-0 select-none flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground",
        // The desktop 84px strip includes its 1px right hairline (83px inside). Balancing it with 1px on the left
        // keeps the inner box even (82px) so 60px entries stand at 12..72 (middle 42, matching the sidebar icon) and
        // 36px pictures at 24..60, all on whole pixels.
        drawer ? "pt-2" : "pl-px pt-12",
      )}
      style={{ width: RAIL_STRIP_PX[presentation] }}
    >
      <AppRailScroller mode={whole} boxRef={roomRef}>
        <AppRailScroller mode={upper}>
          <ul ref={topRef} className={cn("flex shrink-0 flex-col", RAIL_GAP)}>{items(groups.top)}</ul>
          <Divider />
          <AppRailScroller
            mode={middle}
            hereKey={here ? appRailEntryKey(here) : undefined}
            stickyAtPx={stickyAtPx}
            contentRef={middleRef}
            className={RAIL_GAP}
          >
            <ul className={cn("flex flex-col", RAIL_GAP)}>{items(middleEntries, middle === "scrolls")}</ul>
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
          </AppRailScroller>
        </AppRailScroller>
        <Divider />
        <ul ref={footRef} className={cn("flex shrink-0 flex-col pb-2", RAIL_GAP)}>
          {items(groups.bottom)}
          {card ? <li data-app-rail-card>{card}</li> : null}
        </ul>
      </AppRailScroller>
    </nav>
  );
}
