import { useContext, useMemo } from "react";
import { useOpenChat } from "@/hooks/useOpenChat";
import { GatewayContext } from "@/gateway/store";
import { explainRequest } from "@/lib/operator-explain";
import { answerNeed, type AnswerDeps } from "./answer-need";
import type { NeedActions } from "./NeedCard";

/**
 * What the cards and rows do, on the UI's own connection: an answer and an
 * "Explain more" go to the question's own request, as the bell sends them, and
 * every open closes the pop-up first, then goes to the chat. Nothing here sends
 * on its own except what the person pressed.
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
      explain: (need) => explainRequest(need.id, deps.request),
      open,
    };
  }, [gw, openChat, onClose]);
}
