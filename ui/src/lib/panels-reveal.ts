/**
 * "Bring the tabs forward" for one chat, from anything inside it that is not the chat's workspace itself: a card's
 * pointer line in the transcript (private-repo/1p/plans/panels/ phase 3). The chat (ChatArtifactWorkspace) listens and does what a
 * transcript link does: un-collapses the tabs, and on a phone shows its Preview tab.
 */
type Listener = () => void;
const listeners = new Map<string, Set<Listener>>();

export function requestPanelsReveal(sessionKey: string): void {
  for (const listener of listeners.get(sessionKey) ?? []) listener();
}

export function onPanelsReveal(sessionKey: string | undefined, listener: Listener): () => void {
  if (!sessionKey) return () => undefined;
  let set = listeners.get(sessionKey);
  if (!set) {
    set = new Set();
    listeners.set(sessionKey, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) listeners.delete(sessionKey);
  };
}
