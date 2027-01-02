import { useSyncExternalStore } from "react";

/**
 * A place in the status corner for the page on screen (A-1123-01; Frank, 25 Nov 2026, 19:28: an app page "should have
 * the usual controls any page has at the top right"). The corner (ShellCorner on a desktop, PhoneCorner on a phone)
 * draws one empty slot before the bell and names it here; a page draws its own control into it through a portal
 * (`AppView`'s app menu on an app's page), styled as the corner's round controls are. The stored corner layout and the
 * chevron menu know nothing of it: the slot is empty on every page that puts nothing there.
 */

let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

/** The corner's ref callback for its slot: the element while it is mounted, null once it is gone. */
export function setCornerPageSlot(element: HTMLElement | null): void {
  if (slot === element) return;
  // A second corner never takes the slot from the first while both are mounted; the slot clears only when its own
  // element goes.
  if (element === null || slot === null || !slot.isConnected) {
    slot = element;
    for (const listener of listeners) listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The corner's slot for the page's own control, or null where the page has no corner (a window, a test). */
export function useCornerPageSlot(): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => slot, () => null);
}

/** Whether the desktop corner draws the Inbox icon: true only when tight space hides the rail without a panel (`tight && !panelOpen`) or Compact Sidebar is away or covered by a panel (`away || panelOpen`). */
let cornerInbox = false;
const inboxListeners = new Set<() => void>();

export function setCornerInbox(next: boolean): void {
  if (cornerInbox === next) return;
  cornerInbox = next;
  for (const listener of inboxListeners) listener();
}

export function useCornerInbox(): boolean {
  return useSyncExternalStore(
    (listener) => {
      inboxListeners.add(listener);
      return () => inboxListeners.delete(listener);
    },
    () => cornerInbox,
    () => false,
  );
}
