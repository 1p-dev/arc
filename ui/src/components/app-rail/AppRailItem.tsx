import type { HTMLAttributes, MouseEvent } from "react";
import type { RowAction } from "@/components/RowActionsMenu";
import { cn } from "@/lib/utils";
import { appRailEntryKey, type AppRailEntry, type AppRailPage, type AppRailPresentation } from "./app-rail-types";
import { AppRailActions } from "./AppRailActions";
import { AppRailMenuTile } from "./AppRailMenuTile";
import { AppRailProjectTile, type AppRailSwitcher } from "./AppRailProjectTile";
import { AppRailTile } from "./AppRailTile";
import { opensElsewhere } from "./plain-press";

export interface AppRailItemProps {
  entry: AppRailEntry;
  presentation: AppRailPresentation;
  /** What a right-click or a long press offers. */
  actions: RowAction[];
  onPress: (entry: AppRailEntry, event?: MouseEvent<HTMLElement>) => void;
  onOpenPage: (page: AppRailPage) => void;
  /** On the desktop: what a press on All opens while already on all projects. */
  switcher?: AppRailSwitcher;
  /** Keep this entry pinned at the top of the scrolling middle group (All, except in a low window). */
  sticky?: boolean;
  /** For its place on the rail: what holds and moves it in a drag. */
  place?: HTMLAttributes<HTMLLIElement> & { "data-lifted"?: "" };
}

/** One place on the rail: the entry, with its small menu of pages and its right-click menu where it has them. */
export function AppRailItem({ entry, presentation, actions, onPress, onOpenPage, switcher, sticky = false, place }: AppRailItemProps) {
  const { section } = entry;
  const isAllProjects = entry.kind === "builtin" && entry.ref === "all";
  const lifted = place?.["data-lifted"] !== undefined;

  const press = (event: MouseEvent<HTMLElement>) => {
    if (opensElsewhere(event)) return;
    event.preventDefault();
    onPress(entry, event);
  };

  return (
    <li
      {...place}
      className={cn(
        "group/entry",
        // Keep All visible at the top of the scrolling middle group with its 6px bottom gap masked in the strip tone
        // so scrolled entries fade cleanly beneath it without peeking through. Drop sticky styling while lifted in a drag.
        sticky &&
          !lifted &&
          "sticky top-0 z-10 bg-sidebar after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-1.5 after:bg-sidebar",
        place?.className,
      )}
      data-app-rail-entry={appRailEntryKey(entry)}
      data-app-rail-here={entry.here ? "" : undefined}
      data-app-rail-sticky={sticky ? "" : undefined}
    >
      {/* In the drawer the pages stand in the list beside the rail (AppRailPageList). */}
      {section && presentation === "desktop" ? (
        <AppRailMenuTile entry={{ ...entry, section }} actions={actions} onPress={onPress} onOpenPage={onOpenPage} />
      ) : isAllProjects && switcher && presentation === "desktop" ? (
        <AppRailProjectTile entry={entry} actions={actions} onPress={onPress} switcher={switcher} />
      ) : (
        <AppRailActions actions={actions} presentation={presentation}>
          <AppRailTile entry={entry} presentation={presentation} onClick={press} />
        </AppRailActions>
      )}
    </li>
  );
}
