import type { HTMLAttributes, MouseEvent } from "react";
import type { RowAction } from "@/components/RowActionsMenu";
import { cn } from "@/lib/utils";
import { appRailEntryKey, type AppRailEntry, type AppRailPresentation } from "./app-rail-types";
import { AppRailActions } from "./AppRailActions";
import { AppRailTile } from "./AppRailTile";
import { opensElsewhere } from "./plain-press";

export interface AppRailItemProps {
  entry: AppRailEntry;
  presentation: AppRailPresentation;
  /** What a right-click or a long press offers. */
  actions: RowAction[];
  onPress: (entry: AppRailEntry, event?: MouseEvent<HTMLElement>) => void;
  onMenuOpenChange?: (open: boolean) => void;
  /** For its place on the rail: what holds and moves it in a drag. */
  place?: HTMLAttributes<HTMLLIElement> & { "data-lifted"?: "" };
}

/** One place on the rail: the entry, with its right-click menu where it has one. */
export function AppRailItem({ entry, presentation, actions, onPress, onMenuOpenChange, place }: AppRailItemProps) {
  const press = (event: MouseEvent<HTMLElement>) => {
    if (opensElsewhere(event)) return;
    event.preventDefault();
    onPress(entry, event);
  };

  return (
    <li
      {...place}
      className={cn("group/entry", place?.className)}
      data-app-rail-entry={appRailEntryKey(entry)}
      data-app-rail-here={entry.here ? "" : undefined}
    >
      <AppRailActions actions={actions} presentation={presentation} onOpenChange={onMenuOpenChange}>
        <AppRailTile entry={entry} presentation={presentation} onClick={press} />
      </AppRailActions>
    </li>
  );
}
