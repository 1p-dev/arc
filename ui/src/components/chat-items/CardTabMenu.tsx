import { useEffect } from "react";
import { useAuiState } from "@assistant-ui/store";
import { agentShowedCardInTab } from "./card-shown-in-tab";
import { useChatItemPlaces } from "./chat-items-context";
import { ItemTabMenu } from "./ItemPlaceMenu";

/** A card's menu on the tabs' band, and on the bar of the card's own window, which it keeps open while an answer is unsent. A card the agent showed in a tab has only its line in the chat, so "In the chat" is not offered. */
export function CardTabMenu({
  uiId,
  title,
  answering,
  unsent,
  refusal,
  openedBy,
}: {
  uiId: string;
  title: string;
  answering: boolean;
  unsent: boolean;
  refusal?: string;
  openedBy?: "agent" | "operator";
}) {
  const holdOpen = useChatItemPlaces()?.holdOpen;
  useEffect(() => holdOpen?.(unsent, refusal && `${title}: ${refusal}`), [holdOpen, unsent, refusal, title]);
  // A card that is drawn anew says it for itself.
  useEffect(() => () => holdOpen?.(false), [holdOpen]);
  const shownInTab = useAuiState((s) => agentShowedCardInTab(s.thread.messages, uiId));
  return <ItemTabMenu movable={{ item: { kind: "card", uiId }, title, onlyLineInChat: shownInTab ?? openedBy === "agent" }} disabled={answering} />;
}
