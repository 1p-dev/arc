import { useCallback, useEffect } from "react";
import { useOperatorTeamChatDisplay } from "@/contexts/OperatorIdentityContext";
import { useGateway } from "@/gateway/hooks";
import {
  getCachedSessionIndexEntry,
  loadSessionIndexEntry,
  patchCachedSessionIndexEntry,
  useSessionIndexEntry,
} from "@/gateway/sessionIndexReadCache";
import { readChatTeamChatDisplay, type TeamChatDisplayMode } from "@/lib/team-chat-display";

export type ChatTeamChatDisplay = {
  /** The chat's own mode (This chat › Messages), or null while it follows All chats. */
  own: TeamChatDisplayMode | null;
  /** The operator's mode for every chat (All chats › Display). */
  allChats: TeamChatDisplayMode;
  /** What the chat draws with where the setting applies: its own mode, else the one for every chat. */
  mode: TeamChatDisplayMode;
  /** A coding harness's own chat, where every message shows whatever either mode says. */
  harnessChat: boolean;
  /**
   * Gives the chat a mode of its own, or null to follow All chats again. The open chat redraws at once, before the
   * instance answers; the answer is false when the instance did not keep it, and the chat goes back to what it had.
   */
  setOwn: (mode: TeamChatDisplayMode | null) => Promise<boolean>;
};

/**
 * One chat's display of its messages between agents. Its own mode is on its session entry, written by
 * `sessions.patch { teamChatDisplay }` and read off its catalogue row (`session_index.get`, cached in
 * `sessionIndexReadCache.ts`), so it follows the operator to every browser; the mode for every chat is on their
 * contact card. A change from another tab or device arrives as `sessions.changed` for the chat, and the row is read
 * again.
 */
export function useChatTeamChatDisplay(sessionKey: string | null | undefined): ChatTeamChatDisplay {
  const gateway = useGateway();
  const entry = useSessionIndexEntry(sessionKey);
  const { mode: allChats } = useOperatorTeamChatDisplay();

  useEffect(() => {
    if (!sessionKey) return;
    return gateway.on("sessions.changed", (raw: unknown) => {
      const event = raw as { sessionKey?: unknown; reason?: unknown } | null;
      if (event?.sessionKey !== sessionKey || event.reason !== "patch") return;
      void loadSessionIndexEntry(gateway, sessionKey, { force: true }).catch(() => {});
    });
  }, [gateway, sessionKey]);

  const setOwn = useCallback(
    async (next: TeamChatDisplayMode | null): Promise<boolean> => {
      if (!sessionKey) return false;
      const before = getCachedSessionIndexEntry(gateway, sessionKey)?.teamChatDisplay ?? null;
      patchCachedSessionIndexEntry(gateway, sessionKey, { teamChatDisplay: next });
      try {
        const response = await gateway.request("sessions.patch", { key: sessionKey, teamChatDisplay: next });
        if (response.ok) return true;
      } catch {
        // Kept as not saved, below.
      }
      // Only this choice goes back: a newer one made while it was on its way stands.
      if ((getCachedSessionIndexEntry(gateway, sessionKey)?.teamChatDisplay ?? null) === next) {
        patchCachedSessionIndexEntry(gateway, sessionKey, { teamChatDisplay: before });
      }
      return false;
    },
    [gateway, sessionKey],
  );

  const own = readChatTeamChatDisplay(entry?.teamChatDisplay);
  return { own, allChats, mode: own ?? allChats, harnessChat: entry?.harnessChat === true, setOwn };
}
