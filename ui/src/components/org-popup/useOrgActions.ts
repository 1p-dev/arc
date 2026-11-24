import { useContext, useMemo } from "react";
import { useOpenChat } from "@/hooks/useOpenChat";
import { GatewayContext } from "@/gateway/store";
import { prefillComposer } from "@/lib/composer-prefill";
import { answerQuestion, answerWithText, type AnswerDeps } from "./answer-question";
import type { NeedActions } from "./NeedCard";

/**
 * What the cards and rows do, on the UI's own connection: an answer goes to the
 * asking chat as the person's own message, and "Answer in the chat" and every
 * open close the pop-up first, then go to the chat. Nothing here sends on its
 * own except the two answer calls the person pressed.
 */
export function useOrgActions(onClose: () => void): NeedActions {
  const gw = useContext(GatewayContext);
  const openChat = useOpenChat();
  return useMemo(() => {
    const deps: AnswerDeps = {
      request: (method, params) => gw.request(method, params),
      now: () => Date.now(),
      newKey: () => crypto.randomUUID(),
    };
    const open = (sessionKey: string) => {
      onClose();
      openChat(sessionKey);
    };
    return {
      answer: (need, label) => answerQuestion({ taskId: need.taskId, label, sessionKey: need.sessionKey }, deps),
      answerWithText: (need, text) => answerWithText({ taskId: need.taskId, text, sessionKey: need.sessionKey }, deps),
      answerInChat: (need, text) => {
        prefillComposer(need.sessionKey, text);
        open(need.sessionKey);
      },
      open,
    };
  }, [gw, openChat, onClose]);
}
