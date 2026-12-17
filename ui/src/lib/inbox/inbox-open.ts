import { useSyncExternalStore } from "react";

/**
 * The one way the rest of the app opens the Inbox panel (about 80% of the window, or the full-height sheet on a
 * phone): the corner's tray icon, the "N waiting on you" line in the "What's happening" pop-up, entry links in a chat,
 * and Live arc's and Activity's links. `openInbox()` opens it on the list; `openInbox(id)` opens it on that entry.
 * The page (`/inbox`) is the same component and is reached by its sidebar row, not through here.
 */
export type InboxPanelState = { open: boolean; entryId: string | null; seq: number };

let state: InboxPanelState = { open: false, entryId: null, seq: 0 };
const listeners = new Set<() => void>();

function set(next: InboxPanelState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function openInbox(entryId?: string | null): void {
  const id = typeof entryId === "string" && entryId.trim() ? entryId.trim() : null;
  set({ open: true, entryId: id, seq: state.seq + 1 });
}

export function closeInbox(): void {
  if (!state.open) return;
  set({ open: false, entryId: null, seq: state.seq + 1 });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): InboxPanelState {
  return state;
}

export function useInboxPanelState(): InboxPanelState {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** For tests: back to closed. */
export function resetInboxPanelForTests(): void {
  state = { open: false, entryId: null, seq: 0 };
}
