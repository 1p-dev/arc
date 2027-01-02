import { useCallback } from "react";
import { EasedChange } from "@/components/chat/EasedChange";
import { readShowTabId, readUiId, UiCardEntry, type CardPlaceControl, type UiCardEntryProps } from "@/components/ui-cards/chat/UiCardEntry";
import { chatItemKey, type ChatItem } from "./chat-item";
import { useChatItemPlaces, useItemPlace, useOfferedPlaces } from "./chat-items-context";
import { ItemPlaceIcon } from "./ItemPlaceMenu";
import { MovedItemLine } from "./MovedItemLine";

/**
 * A `ui_show` call in a reply. On the chat page the card carries the icon, and is its line while it is shown somewhere
 * else. A card the agent put in a tab itself keeps the line its call gives it, open or closed (`CardTabPointer`): were
 * such cards to come back when their tab closes, every past question of a quiz would appear in the chat at once.
 */
export function CardInChat(props: Omit<UiCardEntryProps, "placeControl">) {
  const places = useChatItemPlaces();
  const uiId = readUiId(props.result);
  if (!places || !uiId) return <UiCardEntry {...props} />;
  if (readShowTabId(props.result)) {
    if (!places.windows.has(chatItemKey({ kind: "card", uiId }))) return <UiCardEntry {...props} />;
    return <MovedItemLine item={{ kind: "card", uiId }} title={titleOfCall(props.args) ?? "Card"} onlyLineInChat />;
  }
  return <MovableCard {...props} uiId={uiId} />;
}

/** The whole title, where the call has it: a tab's is cut to fit the band. */
function titleOfCall(args: UiCardEntryProps["args"]): string | null {
  return typeof args.title === "string" && args.title ? args.title : null;
}

function MovableCard({ uiId, ...props }: UiCardEntryProps & { uiId: string }) {
  const item: ChatItem = { kind: "card", uiId };
  const inChat = useItemPlace(item) === "chat";
  const tab = useChatItemPlaces()?.tabs.get(chatItemKey(item));
  // Where it cannot be moved the card keeps no place for an icon.
  const movable = useOfferedPlaces({ item, title: "" }).length > 1;
  const placeControl = useCallback<CardPlaceControl>(
    ({ title, answering }) => <ItemPlaceIcon movable={{ item: { kind: "card", uiId }, title }} disabled={answering} className="my-0" />,
    [uiId],
  );
  const title = titleOfCall(props.args) ?? tab?.title ?? "Card";
  return (
    <EasedChange on={inChat ? "card" : "line"} staysPut>
      {inChat ? <UiCardEntry {...props} placeControl={movable ? placeControl : undefined} /> : <MovedItemLine item={item} title={title} />}
    </EasedChange>
  );
}
