import { useContext, useMemo } from "react";
import { useOpenChat } from "@/hooks/useOpenChat";
import { GatewayContext } from "@/gateway/store";
import { answerNeed, type AnswerDeps } from "./answer-need";
import type { NeedActions } from "./NeedCard";

/**
 * What the cards and rows do, on the UI's own connection: an answer goes to the
 * question's own request, as the bell sends it, and every open closes the
 * pop-up first, then goes to the chat. Nothing here sends on its own except the
 * answer the person pressed.
 */
export function useOrgActions(onClose: () => void): NeedActions {
  const gw = useContext(GatewayContext);
  const openChat = useOpenChat();
  return useMemo(() => {
    const deps: AnswerDeps = {
      request: (method, params) => gw.request(method, params),
      now: () => Date.now(),
    };
    const open = (sessionKey: string) => {
      onClose();
      openChat(sessionKey);
    };
    return {
      answer: (need, answer) => answerNeed(need.id, answer, deps),
      open,
    };
  }, [gw, openChat, onClose]);
}
