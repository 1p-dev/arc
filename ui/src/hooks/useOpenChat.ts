import { useCallback, useContext } from "react";
import { useNavigate } from "react-router-dom";
import { ChatOpenerContext } from "@/contexts/ChatOpenerContext";
import { useOptionalSession } from "@/contexts/SessionContext";
import { beginEarlyChatOpen } from "@/gateway/chatOpenCoordinator";
import { GatewayContext } from "@/gateway/store";
import { requestChatProjectAdoption } from "@/lib/chat-project-adoption";
import { afterNextPaint, beginChatSurfaceNavigation, pushSidebarChatHistoryEntry } from "@/lib/sidebar-navigation";

/**
 * Open a chat from a surface that is not a sidebar row (the avatar strip, the
 * helpers map), the way a sidebar row opens one: the transcript is hidden and
 * the composer held steady for a paint, the destination's transcript open
 * starts at once, and the session is continued before the route changes, so
 * the chat swaps in place instead of the whole chat tree reloading (operator,
 * 2026-09-16: "the whole chat-input/stream reloads entirely"). A bare route
 * change did none of that.
 *
 * Inside the Sidekick panel the route is the panel's own, so the final step
 * goes through the opener the panel provides (ChatOpenerContext) rather than
 * a `/chat/...` entry the panel's route guard would only bounce; the hidden
 * transcript then comes back on the panel's route commit, as it does under
 * <Layout> (operator, 2026-09-16: a face on the strip left the panel blank
 * until a reload).
 */
export function useOpenChat(): (sessionKey: string) => void {
  const gw = useContext(GatewayContext);
  const navigate = useNavigate();
  const session = useOptionalSession();
  const openInPanel = useContext(ChatOpenerContext);
  return useCallback(
    (sessionKey: string) => {
      requestChatProjectAdoption(sessionKey);
      // The chat already open needs no hidden transcript: the flag clears on
      // the route commit, and a move onto the same chat has nothing to
      // commit, so the transcript stayed hidden until a reload (operator,
      // 2026-09-16, from the helpers map).
      if (sessionKey !== session?.activeSession?.key) beginChatSurfaceNavigation(document);
      beginEarlyChatOpen(gw, sessionKey);
      afterNextPaint(() => {
        void session?.continueSession(sessionKey);
        if (openInPanel) openInPanel(sessionKey);
        else pushSidebarChatHistoryEntry(navigate, sessionKey);
      });
    },
    [gw, navigate, openInPanel, session],
  );
}
