import { ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, EyeOff, Image as ImageIcon, Pencil, PinOff, Trash2 } from "lucide-react";
import type { RowAction } from "@/components/RowActionsMenu";
import { canMoveEntry, canRemoveEntry, entryZone, stepChange, zoneChange, type AppRailChange } from "./app-rail-order";
import type { AppRailEntry, AppRailGroups } from "./app-rail-types";

export interface AppRailEntryHandlers {
  /**
   * Saves one change to the order. Pinning and unpinning a project are changes too: the runtime does both in one. Null
   * on a runtime that keeps no order: what needs it is then not offered.
   */
  change: ((change: AppRailChange) => void) | null;
  /** Opens the "Name and picture" window for a pinned entry. Null when the runtime does not support it. */
  editPicture?: ((entry: AppRailEntry) => void) | null;
  editPage: (pageId: string) => void;
  /** Asks first, then deletes the page itself. */
  deletePage: (pageId: string) => void;
  /** Asks first, then empties the Trash. */
  emptyTrash: () => void;
}

/**
 * What an entry's own menu offers. `groups` is the rail as it is drawn, since up, down and zone moves are read from it.
 * A step that a zone's end stops is greyed and not left out, so the rows stay where the hand expects them.
 */
export function appRailEntryActions(entry: AppRailEntry, groups: AppRailGroups, on: AppRailEntryHandlers): RowAction[] {
  const id = { kind: entry.kind, ref: entry.ref };
  if (entry.kind === "builtin" && entry.ref === "trash") {
    return [{ key: "empty-trash", label: "Empty Trash now", icon: Trash2, destructive: true, onSelect: on.emptyTrash }];
  }
  if (!canMoveEntry(entry)) return [];

  const { change: save } = on;
  const zone = entryZone(groups, id);
  const step = (key: string, label: string, icon: RowAction["icon"], by: -1 | 1): RowAction => {
    const change = stepChange(groups, id, by);
    return { key, label, icon, disabled: change === null, onSelect: () => { if (change) save?.(change); } };
  };
  const moveZone = (): RowAction[] => {
    if (!zone) return [];
    const targetZone = zone === "top" ? "bottom" : "top";
    const change = zoneChange(groups, id, targetZone);
    if (!change) return [];
    return [{
      key: targetZone === "bottom" ? "move-to-bottom" : "move-to-top",
      label: targetZone === "bottom" ? "Move to bottom" : "Move to top",
      icon: targetZone === "bottom" ? ArrowDownToLine : ArrowUpToLine,
      onSelect: () => save?.(change),
    }];
  };
  const isPage = entry.kind === "page";
  const isProject = entry.kind === "project";
  const canEditPicture = (isProject || entry.kind === "chat") && Boolean(on.editPicture);

  return [
    ...(canEditPicture
      ? [{ key: "name-and-picture", label: "Name and picture", icon: ImageIcon, onSelect: () => on.editPicture?.(entry) }]
      : []),
    ...(isPage ? [{ key: "edit-page", label: "Edit page", icon: Pencil, onSelect: () => on.editPage(entry.ref) }] : []),
    ...(save ? [step("move-up", "Move up", ArrowUp, -1), step("move-down", "Move down", ArrowDown, 1), ...moveZone()] : []),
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
