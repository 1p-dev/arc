import { useSyncExternalStore } from "react";

/**
 * "The chat on screen has tabs open" (private-repo/1p/plans/panels/), for the shell. The
 * producer (ChatArtifactWorkspace, which reads the chat's tabs) and the
 * consumer (Layout's status corner, which shrinks to the bell while tabs are
 * open, ruling 9) sit on opposite sides of the router outlet, the same
 * boundary `mobile-preview-store.ts` bridges.
 */

let open = false;
const listeners = new Set<() => void>();

export function setPanelsOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): boolean {
  return open;
}

export function usePanelsOpen(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
