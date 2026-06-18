import { useSyncExternalStore } from "react";

/**
 * Tiny external store for "the mobile layout is showing the Preview tab
 * full-screen". It exists because the producer and the consumer live on
 * opposite sides of a context boundary:
 *
 *   - Producer: ChatArtifactWorkspace, which owns the chat/preview tab state
 *     (`mobileTab`) and sits INSIDE its own RightPanelProvider.
 *   - Consumer: Layout, which renders the mobile BottomTabBar and reserves
 *     padding for it -- and wraps the router <Outlet>, so it sits ABOVE the
 *     RightPanelProvider and can't read that context.
 *
 * A module-level store with useSyncExternalStore bridges them without a
 * provider. When the preview is full-screen on mobile, Layout hides the bottom
 * bar and drops its reserved padding so the preview gets the whole viewport.
 */

let active = false;
const listeners = new Set<() => void>();

export function setMobilePreviewActive(next: boolean): void {
  if (active === next) return;
  active = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): boolean {
  return active;
}

export function useMobilePreviewActive(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
