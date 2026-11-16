import { shareCountBadge } from "./share-counts";
import { useChatShares } from "./useChatShares";

/**
 * What the chat's Share control says, wherever it stands (the strip's Share button, the ⋮'s "Share…"): whether a
 * share bound to this chat or asked from it is asked or active, or a read-only copy of it is live, the count of join requests waiting on the chat's owned
 * shares (null when none), and its accessible name, which says that sharing is on, the members and the requests.
 */
export function useShareControlState(sessionKey: string): { sharing: boolean; badge: string | null; name: string } {
  const chat = useChatShares(sessionKey);
  // A read-only copy anyone with its link can read is sharing too.
  const sharing = chat.active || chat.readonlyCopy !== null;
  const badge = chat.active ? shareCountBadge(chat.pendingRequests) : null;
  const members = chat.members.length;
  const name = sharing
    ? [
        "Sharing is on",
        ...(chat.readonlyCopy ? ["a read-only copy"] : []),
        ...(chat.active ? [`${members} ${members === 1 ? "member" : "members"}`] : []),
        ...(badge ? [`${badge} ${chat.pendingRequests === 1 ? "request" : "requests"} waiting`] : []),
      ].join(", ")
    : "Share";
  return { sharing, badge, name };
}
