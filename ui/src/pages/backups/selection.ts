// A picker's selection that never needs every id on the client. "Select all"
// means everything in scope, including rows not loaded yet, minus the rows
// unticked since; a hand pick is the ticked ids. On the wire this becomes the
// contract's `SelectionMode` (`selectionKeyToWire` in gateway/backupApi.ts).

import type { SelectionMode } from "@/gateway/backupApi";

export type PickerSelection =
  | { mode: "all"; except: ReadonlySet<string> }
  | { mode: "some"; ids: ReadonlySet<string> };

export const NOTHING_SELECTED: PickerSelection = { mode: "some", ids: new Set() };

export function selectAll(): PickerSelection {
  return { mode: "all", except: new Set() };
}

export function isPicked(selection: PickerSelection, id: string): boolean {
  return selection.mode === "all" ? !selection.except.has(id) : selection.ids.has(id);
}

export function togglePicked(selection: PickerSelection, id: string): PickerSelection {
  if (selection.mode === "all") {
    const except = new Set(selection.except);
    if (except.has(id)) except.delete(id);
    else except.add(id);
    return { mode: "all", except };
  }
  const ids = new Set(selection.ids);
  if (ids.has(id)) ids.delete(id);
  else ids.add(id);
  return { mode: "some", ids };
}

/** Ticks or unticks several rows at once (a Shift-click range). */
export function setPicked(selection: PickerSelection, ids: readonly string[], picked: boolean): PickerSelection {
  if (selection.mode === "all") {
    const except = new Set(selection.except);
    for (const id of ids) {
      if (picked) except.delete(id);
      else except.add(id);
    }
    return { mode: "all", except };
  }
  const next = new Set(selection.ids);
  for (const id of ids) {
    if (picked) next.add(id);
    else next.delete(id);
  }
  return { mode: "some", ids: next };
}

/** How many are picked out of `total` in scope. */
export function pickedCount(selection: PickerSelection, total: number): number {
  return selection.mode === "all" ? Math.max(0, total - selection.except.size) : selection.ids.size;
}

/** The header checkbox: every row, some rows, or none. */
export function selectAllState(selection: PickerSelection, total: number): boolean | "indeterminate" {
  const count = pickedCount(selection, total);
  if (count === 0) return false;
  if (selection.mode === "all" && selection.except.size === 0) return true;
  return count >= total && total > 0 ? true : "indeterminate";
}

export function toSelectionMode(selection: PickerSelection): SelectionMode {
  return selection.mode === "all"
    ? { mode: "all", except: [...selection.except].sort() }
    : { mode: "some", ids: [...selection.ids].sort() };
}

export function isEmptySelection(selection: PickerSelection, total: number | null): boolean {
  if (selection.mode === "some") return selection.ids.size === 0;
  return total !== null && selection.except.size >= total;
}
