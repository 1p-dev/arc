import { useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import type { RowAction } from "@/components/RowActionsMenu";
import type { AppRailEntry } from "./app-rail-types";
import { RAIL_MENU_OFFSET_PX } from "./app-rail-measures";
import { AppRailActions } from "./AppRailActions";
import { AppRailTile } from "./AppRailTile";
import { opensElsewhere } from "./plain-press";

/** The list of projects to switch to. */
export type AppRailSwitcher = (close: () => void) => ReactNode;

export interface AppRailProjectTileProps {
  entry: AppRailEntry;
  actions: RowAction[];
  onPress: (entry: AppRailEntry, event?: MouseEvent<HTMLElement>) => void;
  switcher: AppRailSwitcher;
}

const entryOneIsIn = () => document.querySelector<HTMLElement>('[data-app-rail="desktop"] [data-app-rail-here] button');

/**
 * All projects on the desktop rail. From a single project a press goes to all
 * projects; while already on all projects it opens the list of every project
 * (concrete project entries never open that list).
 *
 * It is one component either way, so that the All entry stays the same button,
 * with the focus on it, when a press takes the person to all projects.
 */
export function AppRailProjectTile({ entry, actions, onPress, switcher }: AppRailProjectTileProps) {
  const { here, name } = entry;
  const tileRef = useRef<HTMLElement>(null);
  const [open, setOpenState] = useState(false);
  /** It closed because the person went elsewhere, so the focus stays with them. */
  const leftRef = useRef(false);
  const setOpen = (next: boolean) => {
    if (next) leftRef.current = false;
    setOpenState(next);
  };
  // Another window can switch the project while the list is open here.
  if (open && !here) setOpenState(false);

  const onEntry = ({ target }: Pick<Event, "target">) => target instanceof Node && tileRef.current?.contains(target) === true;
  const press = (event: MouseEvent<HTMLElement>) => {
    if (opensElsewhere(event)) return;
    event.preventDefault();
    if (!here) onPress(entry, event);
    // The second click of a double one that went to this project a moment ago is not a press for its list.
    else if (event.detail < 2) setOpen(!open);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {/* The entry alone, as in AppRailMenuTile: a right-click in the list is not one on the entry. */}
      <AppRailActions
        actions={actions}
        onOpenChange={(menuOpen) => {
          if (!menuOpen || !open) return;
          leftRef.current = true;
          setOpen(false);
        }}
      >
        <PopoverAnchor asChild>
          <AppRailTile
            ref={tileRef}
            entry={entry}
            onClick={press}
            {...(here ? { title: `${name}, switch project`, "aria-haspopup": "dialog" as const, "aria-expanded": open } : {})}
          />
        </PopoverAnchor>
      </AppRailActions>
      <PopoverContent
        side="right"
        sideOffset={RAIL_MENU_OFFSET_PX}
        align="start"
        arrow
        collisionPadding={8}
        aria-label="Switch project"
        className="w-72 p-0"
        onPointerDownOutside={(event) => {
          if (!onEntry(event)) leftRef.current = true;
        }}
        // A press on the entry itself is the entry's to answer: it closes the list.
        onInteractOutside={(event) => {
          if (onEntry(event)) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (leftRef.current) return;
          // After a switch that is another entry, and this one may be gone: a project that isn't pinned leaves the rail.
          const target = entryOneIsIn();
          if (!target) return;
          // The page gone to may have taken focus (e.g. a new chat's composer): keep focus there, still bring the chosen
          // project into view below sticky All.
          if (document.activeElement === document.body) target.focus();
          else target.scrollIntoView?.({ block: "nearest" });
        }}
      >
        {switcher(() => setOpen(false))}
      </PopoverContent>
    </Popover>
  );
}
