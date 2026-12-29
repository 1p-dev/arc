import type { CSSProperties } from "react";
import type { RowAction } from "@/components/RowActionsMenu";
import type { EntryPictureSize } from "@/components/entry-picture/EntryPicture";
import type { AppRailPresentation } from "./app-rail-types";

/** The height and width of the place every entry's picture stands in, whether it holds a picture, a line icon or a face. */
export const RAIL_PICTURE_PX: EntryPictureSize = 36;
/** The icon inside its tile: a page's, such as Chats or Dashboard, and that of a project, All, the plus or a fallback. */
export const RAIL_ICON_PX = { page: 20, other: 18 } as const;
/** From the top of one entry to the top of the next, the same everywhere on the rail. */
export const RAIL_STEP_PX = 70;

/** Between two entries, so that the darker background of one never touches the next. `RAIL_GAP` is the same as a class. */
const GAP_PX = 6;
export const RAIL_GAP = "gap-1.5";
/** A line between two groups, with its room above and below: `my-1.5 h-px`. */
export const RAIL_DIVIDER_PX = 2 * GAP_PX + 1;
/** One entry's own height, its darker background's. */
export const RAIL_ENTRY_PX = RAIL_STEP_PX - GAP_PX;

/**
 * An entry's height is set, not left to what is in it: whatever its picture, name or count, and chosen or not, the
 * next entry stands in the same place.
 */
export const RAIL_TILE_STYLE: CSSProperties = { height: RAIL_ENTRY_PX };
export const RAIL_PICTURE_STYLE: CSSProperties = { width: RAIL_PICTURE_PX, height: RAIL_PICTURE_PX };

/** The strip's own width, its hairline included. The page frame reads it to stand the list beside the rail. */
export const RAIL_STRIP_PX: Record<AppRailPresentation, number> = { desktop: 84, drawer: 68 };

/**
 * An entry stands in the middle of its strip, narrower than that. The drawer's names are larger, so its entries are 4px
 * wider and a name's own margin 1px smaller: "Dashboard", the longest name of a built-in entry, has to stand whole in both.
 */
export const RAIL_WIDTHS: Record<AppRailPresentation, { tile: string; name: string }> = {
  desktop: { tile: "w-[60px]", name: "px-1" },
  drawer: { tile: "w-16", name: "px-[3px]" },
};

/** What an entry's menu hangs from is as wide as the entry and not the strip, or the nub would stop short of the entry. */
export const RAIL_ANCHOR = "mx-auto w-fit";

/** The width of one desktop entry, matching `RAIL_WIDTHS.desktop.tile`. */
const DESKTOP_TILE_PX = 60;

/**
 * How far a desktop menu or popover stands from its entry so the box begins clear of the strip's hairline and the
 * nub's tip touches the line: half the spare strip width (`(84 - 60) / 2 = 12px`) plus the 1px margin overlap on the
 * arrow SVG (`dropdown-menu.tsx`, `popover.tsx`), placing the tip at 84px and the box at 93px, matching AccountPanel.
 */
export const RAIL_MENU_OFFSET_PX = (RAIL_STRIP_PX.desktop - DESKTOP_TILE_PX) / 2 + 1;

/** Only the desktop strip clears its wider margin; the phone's drawer keeps menus flush with its entries. */
export function railMenuSideOffset(presentation: AppRailPresentation): number | undefined {
  return presentation === "desktop" ? RAIL_MENU_OFFSET_PX : undefined;
}

/** How near the menu's corner the nub may sit. Less than the shared menu's own 40px, so it reaches an entry's middle. */
export const RAIL_NUB_PADDING = 16;

/** A menu starts at its entry's top edge, but one row is too short for the nub to come down to the entry's middle. */
export function railMenuAlign(actions: readonly RowAction[]): "start" | "center" {
  return actions.length === 1 ? "center" : "start";
}
