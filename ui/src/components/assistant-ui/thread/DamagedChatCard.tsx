import { useState } from "react";
import { Notice } from "@/components/ui/notice";
import { useChatPresenceSurface } from "@/components/assistant-ui/AgentRuntimeProvider";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import { useGateway } from "@/gateway/hooks";
import { useStartAgentChat } from "@/hooks/useStartAgentChat";
import { useOptionalSiteAssist } from "@/site-assist/SiteAssistContext";
import { DAMAGED_CHAT_TITLE, damagedChatWords, type DamagedChat } from "@/lib/damaged-chat";
import { WarningSign } from "@/components/chat/WarningSign";

/** The line under "Reset this chat" when the runtime gave no sentence of its own. */
const RESET_FAILED_LINE = "Could not reset this chat. Try again.";

/**
 * The card a chat shows while its stored settings can't be read (`lib/damaged-chat.ts`), in the look of the thread's
 * other failure cards. It is the page's own, never a transcript row: nothing is stored for such a chat.
 *
 * "Start a new chat" opens another chat with the same agent and leaves this one as it is. The button of that name on the
 * corrupted-transcript card resets its chat instead, which here would throw the chat's settings away unasked. A chat
 * that can't be replaced is reset, and `replaceDamagedSettings` says the person was told what that costs.
 */
export function DamagedChatCard({ damagedChat, sessionKey }: { damagedChat: DamagedChat; sessionKey: string | null | undefined }) {
  const gateway = useGateway();
  const startAgentChat = useStartAgentChat();
  // The Help sidebar holds its own chat: a new one starts in the sidebar, and the page beside it stays where it is.
  const siteAssist = useOptionalSiteAssist();
  const helpSidebar = useChatPresenceSurface() === "site-assist" ? siteAssist : null;
  const [resetting, setResetting] = useState(false);
  const [resetProblem, setResetProblem] = useState<string | null>(null);
  const words = damagedChatWords(damagedChat);

  const startNewChat = () => {
    if (helpSidebar) helpSidebar.startNewConversation();
    else startAgentChat(parseAgentIdFromKey(sessionKey ?? "") ?? "main");
  };

  // On success the chat reloads on the `sessions.changed` reset that follows (useChatSync), which takes the card away.
  const resetChat = async () => {
    if (!sessionKey) return;
    setResetProblem(null);
    setResetting(true);
    try {
      const res = await gateway.request("sessions.reset", {
        key: sessionKey,
        reason: "reset",
        replaceDamagedSettings: true,
      });
      if (!res.ok) setResetProblem(res.error?.message?.trim() || RESET_FAILED_LINE);
    } catch {
      setResetProblem(RESET_FAILED_LINE);
    } finally {
      setResetting(false);
    }
  };

  return (
    <Notice thread tone="warning" accent role="status" data-damaged-chat>
      <div className="flex items-start gap-2.5">
        <WarningSign className="h-5 w-5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="notice-title">{DAMAGED_CHAT_TITLE}</div>
          <div className="mt-0.5 text-muted-foreground">{words.text}</div>
          <div className="mt-2">
            <button
              type="button"
              onClick={damagedChat.replaceable ? startNewChat : () => void resetChat()}
              disabled={resetting}
              className="inline-flex items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors disabled:opacity-50"
            >
              {words.button}
            </button>
            {resetProblem && (
              <p role="alert" className="mt-1 text-[11px] text-destructive">
                {resetProblem}
              </p>
            )}
          </div>
        </div>
      </div>
    </Notice>
  );
}
