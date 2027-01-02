/**
 * "Bring the tabs forward" for one chat, from anything inside it that is not the chat's workspace itself: a card's
 * pointer line in the transcript (private-repo/1p/plans/panels/ phase 3). The chat (ChatArtifactWorkspace) listens and does what a
 * transcript link does: un-collapses the tabs, and on a phone shows its Preview tab. And the way back: on a phone, where
 * the chat and its tabs take turns on the screen, an item put back in the chat brings the chat forward.
 */
type Listener = () => void;

function requests() {
  const listeners = new Map<string, Set<Listener>>();
  return {
    request(sessionKey: string): void {
      for (const listener of listeners.get(sessionKey) ?? []) listener();
    },
    on(sessionKey: string | undefined, listener: Listener): () => void {
      if (!sessionKey) return () => undefined;
      const set = listeners.get(sessionKey) ?? new Set();
      listeners.set(sessionKey, set);
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0 && listeners.get(sessionKey) === set) listeners.delete(sessionKey);
      };
    },
  };
}

const tabs = requests();
const chat = requests();

export const requestPanelsReveal = tabs.request;
export const onPanelsReveal = tabs.on;
export const requestChatReveal = chat.request;
export const onChatReveal = chat.on;
