import type { CSSProperties } from "react";
import type { RowAction } from "@/components/RowActionsMenu";
import type { EntryPictureSize } from "@/components/entry-picture/EntryPicture";
import type { AppRailPresentation } from "./app-rail-types";

/** The height and width of the place every entry's picture stands in, whether it holds a picture, a line icon or a face. */
export const RAIL_PICTURE_PX: EntryPictureSize = 36;
/** The icon inside its tile: desktop icons are uniform at 20px; the drawer keeps its 20px/18px split. */
export const RAIL_ICON_PX: Record<AppRailPresentation, { page: number; other: number }> = {
  desktop: { page: 20, other: 20 },
  drawer: { page: 20, other: 18 },
};
/** From the top of one entry to the top of the next, per presentation. */
export const RAIL_STEP_PX: Record<AppRailPresentation, number> = { desktop: 54, drawer: 68 };

/** Between two entries, per presentation. `RAIL_GAP` is the matching Tailwind class. */
export const RAIL_GAP_PX: Record<AppRailPresentation, number> = { desktop: 10, drawer: 4 };
export const RAIL_GAP: Record<AppRailPresentation, string> = { desktop: "gap-2.5", drawer: "gap-1" };
/** One entry's own press-target height, per presentation. */
export const RAIL_ENTRY_PX: Record<AppRailPresentation, number> = {
  desktop: RAIL_STEP_PX.desktop - RAIL_GAP_PX.desktop,
  drawer: RAIL_STEP_PX.drawer - RAIL_GAP_PX.drawer,
};

/**
 * An entry's height is set, not left to what is in it: whatever its picture, name or count, and chosen or not, the
 * next entry stands in the same place.
 */
export const RAIL_TILE_STYLE: Record<AppRailPresentation, CSSProperties> = {
  desktop: { height: RAIL_ENTRY_PX.desktop },
  drawer: { height: RAIL_ENTRY_PX.drawer },
};
export const RAIL_PICTURE_STYLE: CSSProperties = { width: RAIL_PICTURE_PX, height: RAIL_PICTURE_PX };

/** The strip's own width, its hairline included. The page frame reads it to stand the list beside the rail. */
export const RAIL_STRIP_PX: Record<AppRailPresentation, number> = { desktop: 64, drawer: 68 };

/**
 * An entry stands in the middle of its strip. Desktop entries are 44x44 icon targets with no text beneath; the phone
 * drawer keeps 64px entries with 2px side margins so "Dashboard" fits on one line at 68px.
 */
export const RAIL_WIDTHS: Record<AppRailPresentation, { tile: string; name: string }> = {
  desktop: { tile: "w-[44px]", name: "" },
  drawer: { tile: "w-16", name: "px-0.5" },
};

/** What an entry's menu hangs from is as wide as the entry and not the strip, or the nub would stop short of the entry. */
export const RAIL_ANCHOR = "mx-auto w-fit";

/** The width of one desktop entry, matching `RAIL_WIDTHS.desktop.tile`. */
const DESKTOP_TILE_PX = 44;

/**
 * How far a desktop menu or popover stands from its entry so the box begins clear of the strip's hairline and the
 * nub's tip touches the line: half the spare strip width (`(64 - 44) / 2 = 10px`) plus the 1px margin overlap on the
 * arrow SVG (`dropdown-menu.tsx`, `popover.tsx`), placing the tip at 64px and the box at 73px, matching AccountPanel.
 */
export const RAIL_MENU_OFFSET_PX = (RAIL_STRIP_PX.desktop - DESKTOP_TILE_PX) / 2 + 1;

/**
 * How far a desktop hover label stands from its entry: `(64 - 44) / 2 = 10px` to the strip's edge, plus the compact
 * 6px nub, placing the label box 6px past the strip's edge (70px) with the nub tip at the hairline (64px).
 */
export const RAIL_LABEL_OFFSET_PX = (RAIL_STRIP_PX.desktop - DESKTOP_TILE_PX) / 2;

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
