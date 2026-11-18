import { useSyncExternalStore } from "react";
import type { PanelsSide } from "@/lib/panels-side";

/**
 * The tabs' one toggle, for the shell (private-repo/1p/plans/panels/ ruling 31). The chat on
 * screen (ChatArtifactWorkspace) knows its tabs and what a press does; the
 * status corner draws the button at the top right, the mirror of the sidebar
 * icon at the top left. They sit on opposite sides of the router outlet, the
 * boundary `panels-open-store.ts` bridges too. Null while a press could do
 * nothing (the new-chat page, a chat with no tabs and no workspace), on a phone
 * and in the Sidekick panel.
 */

export type PanelsToggle = {
  /** What a press does: hide the tabs on screen, show the collapsed ones, or open the Files tab. */
  mode: "hide" | "show" | "files";
  /** The tabs waiting while collapsed. */
  count: number;
  /** The first-time breathing ring, or the brief flash after a background write (B50). */
  attention: "discover" | "activity" | null;
  onToggle: () => void;
  /** Which side of the page the tabs are on, so the button's glyph shows it. Absent means right, where tabs open. */
  side?: PanelsSide;
};

let current: PanelsToggle | null = null;
const listeners = new Set<() => void>();

export function setPanelsToggle(next: PanelsToggle | null): void {
  if (
    current === next ||
    (current &&
      next &&
      current.mode === next.mode &&
      current.count === next.count &&
      current.attention === next.attention &&
      current.onToggle === next.onToggle &&
      current.side === next.side)
  ) {
    return;
  }
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): PanelsToggle | null {
  return current;
}

export function usePanelsToggle(): PanelsToggle | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
