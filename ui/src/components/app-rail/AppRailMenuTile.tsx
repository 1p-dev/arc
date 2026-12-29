import { useRef, type MouseEvent } from "react";
import { Link } from "react-router-dom";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { RowAction } from "@/components/RowActionsMenu";
import { HOVER_MENU_ROW, hoverMenuFocus } from "@/lib/hover-menu-focus";
import { cn } from "@/lib/utils";
import type { AppRailEntry, AppRailPage } from "./app-rail-types";
import { RAIL_ANCHOR, RAIL_MENU_OFFSET_PX, RAIL_NUB_PADDING } from "./app-rail-measures";
import { pageLabel } from "./app-rail-page-label";
import { AppRailActions } from "./AppRailActions";
import { AppRailPageCount } from "./AppRailPageCount";
import { AppRailTile } from "./AppRailTile";
import { opensElsewhere } from "./plain-press";
import { useRailMenu } from "./useRailMenu";

/** The hover fill is the row's own: a menu that resting opened focuses no row, and the menu's fill follows the focus. */
const ROW = `h-8 gap-2.5 rounded-[9px] px-2 py-0 text-sm ${HOVER_MENU_ROW}`;

export interface AppRailMenuTileProps {
  entry: AppRailEntry & { section: NonNullable<AppRailEntry["section"]> };
  actions: RowAction[];
  onPress: (entry: AppRailEntry) => void;
  onOpenPage: (page: AppRailPage) => void;
}

/**
 * An entry with pages under it, and the small menu of those pages beside it: the entry's own page at the head, where
 * it has one, then the rest. `useRailMenu` says when it opens. The Admin menu's rail has the same look and its own
 * rules (`sidebar/AdminRailSection.tsx`): there a finger's press follows the link.
 */
export function AppRailMenuTile({ entry, actions, onPress, onOpenPage }: AppRailMenuTileProps) {
  const { own, pages } = entry.section;
  const tileRef = useRef<HTMLElement>(null);
  const menu = useRailMenu({ hasPage: entry.to !== undefined, onPress: () => onPress(entry) });

  const openPage = (page: AppRailPage) => (event: MouseEvent) => {
    if (opensElsewhere(event)) return;
    event.preventDefault();
    // Taking the press here also keeps the menu's own closing from running.
    menu.close();
    onOpenPage(page);
  };

  const focus = hoverMenuFocus({ movesFocus: menu.movesFocus, returnFocusTo: () => tileRef.current });

  return (
    <div className={cn("relative", RAIL_ANCHOR)}>
      <AppRailActions actions={actions} onOpenChange={menu.giveWay}>
        <AppRailTile ref={tileRef} entry={entry} aria-haspopup="menu" aria-expanded={menu.open} {...menu.triggerProps} />
      </AppRailActions>
      <DropdownMenu open={menu.open} onOpenChange={menu.setOpen} modal={false}>
        {/* Only where the menu hangs. As the menu's trigger the entry itself would open it on the way down, and cancel
            the press that the long press for its right-click menu is read from. */}
        <DropdownMenuTrigger asChild>
          <span aria-hidden="true" className="pointer-events-none absolute inset-0" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="right"
          sideOffset={RAIL_MENU_OFFSET_PX}
          align="start"
          arrow
          arrowPadding={RAIL_NUB_PADDING}
          className="min-w-[13rem]"
          // Named by the entry, not by the empty span it hangs from.
          aria-labelledby={undefined}
          aria-label={entry.name}
          data-app-rail-menu={entry.ref}
          {...menu.contentProps}
          {...focus.contentProps}
          // A press on the entry itself is the entry's to answer, not a press outside its menu.
          onInteractOutside={(event) => {
            if (event.target instanceof Node && tileRef.current?.contains(event.target)) event.preventDefault();
          }}
        >
          {own ? (
            <>
              <DropdownMenuItem asChild className={cn(ROW, "font-semibold")} {...focus.itemProps}>
                <Link to={own.to} aria-current={own.current ? "page" : undefined} onClick={openPage(own)}>
                  <span className="min-w-0 flex-1 truncate">{own.name}</span>
                </Link>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          ) : null}
          {pages.map((page) => (
            <DropdownMenuItem
              key={page.key}
              asChild
              className={cn(ROW, page.current && "font-semibold")}
              {...focus.itemProps}
            >
              <Link to={page.to} aria-label={pageLabel(page)} aria-current={page.current ? "page" : undefined} onClick={openPage(page)}>
                <page.icon className="h-4 w-4 shrink-0" strokeWidth={page.current ? 2.25 : 1.75} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{page.name}</span>
                <AppRailPageCount page={page} />
              </Link>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
