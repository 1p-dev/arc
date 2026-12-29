import { ArrowDown, ArrowUp, EyeOff, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import type { RowAction } from "@/components/RowActionsMenu";
import { canMoveEntry, canRemoveEntry, stepChange, type AppRailChange } from "./app-rail-order";
import type { AppRailEntry, AppRailGroups } from "./app-rail-types";

export interface AppRailEntryHandlers {
  /**
   * Saves one change to the order. Pinning and unpinning a project are changes too: the runtime does both in one. Null
   * on a runtime that keeps no order: what needs it is then not offered.
   */
  change: ((change: AppRailChange) => void) | null;
  editPage: (pageId: string) => void;
  /** Asks first, then deletes the page itself. */
  deletePage: (pageId: string) => void;
  /** Asks first, then empties the Trash. */
  emptyTrash: () => void;
}

/**
 * What an entry's own menu offers. `groups` is the rail as it is drawn, since up and down are read from it. A step that
 * the end of the group stops is greyed and not left out, so the rows stay where the hand expects them.
 */
export function appRailEntryActions(entry: AppRailEntry, groups: AppRailGroups, on: AppRailEntryHandlers): RowAction[] {
  const id = { kind: entry.kind, ref: entry.ref };
  if (entry.kind === "builtin" && entry.ref === "trash") {
    return [{ key: "empty-trash", label: "Empty Trash now", icon: Trash2, destructive: true, onSelect: on.emptyTrash }];
  }
  const { change: save } = on;
  if (entry.passing) {
    return save ? [{ key: "pin", label: "Pin project", icon: Pin, onSelect: () => save({ op: "add", entry: id }) }] : [];
  }
  if (!canMoveEntry(entry)) return [];

  const group = [groups.top, groups.middle].find((entries) => entries.some((other) => other.kind === entry.kind && other.ref === entry.ref)) ?? [];
  const step = (key: string, label: string, icon: RowAction["icon"], by: -1 | 1): RowAction => {
    const change = stepChange(group, id, by);
    return { key, label, icon, disabled: change === null, onSelect: () => { if (change) save?.(change); } };
  };
  const isPage = entry.kind === "page";
  const isProject = entry.kind === "project";

  return [
    ...(isPage ? [{ key: "edit-page", label: "Edit page", icon: Pencil, onSelect: () => on.editPage(entry.ref) }] : []),
    ...(save ? [step("move-up", "Move up", ArrowUp, -1), step("move-down", "Move down", ArrowDown, 1)] : []),
    ...(save && canRemoveEntry(entry)
      ? [{
          key: "remove",
          label: isProject ? "Unpin project" : "Remove from here",
          icon: isProject ? PinOff : EyeOff,
          separatorBefore: true,
          onSelect: () => save({ op: "remove", entry: id }),
        }]
      : []),
    ...(isPage ? [{ key: "delete-page", label: "Delete page", icon: Trash2, destructive: true, onSelect: () => on.deletePage(entry.ref) }] : []),
  ];
}
