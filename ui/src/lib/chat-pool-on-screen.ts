import { useSyncExternalStore } from "react";

/**
 * The account pool of the chat on screen, for the shell. The producer (ChatArtifactWorkspace, inside the chat's model
 * context) and the consumer (the status corner's account tiles) sit on opposite sides of the router outlet, the same
 * boundary `panels-open-store.ts` bridges. `poolId` is null while the chat's pool isn't known; no chat is null.
 *
 * More than one chat can be mounted at a time, so each speaks only for itself: the one mounted last counts, and when it
 * goes, the one before it counts again.
 */
export type ChatPoolOnScreen = { chat: string; poolId: string | null };

const mounted = new Map<symbol, ChatPoolOnScreen>();
let current: ChatPoolOnScreen | null = null;
const listeners = new Set<() => void>();

/** What the chat `owner` runs on, or null when it leaves the screen. */
export function setChatPoolOnScreen(owner: symbol, next: ChatPoolOnScreen | null): void {
  // An update keeps the owner's place in the map, so it never passes a chat mounted after it.
  if (next) mounted.set(owner, next);
  else mounted.delete(owner);
  const last = [...mounted.values()].pop() ?? null;
  if (current?.chat === last?.chat && current?.poolId === last?.poolId) return;
  current = last;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = () => current;

export function useChatPoolOnScreen(): ChatPoolOnScreen | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
