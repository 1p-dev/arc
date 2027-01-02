import { requestPanelsReveal } from "@/lib/panels-reveal";
import { chatItemKey, type ChatItem } from "./chat-item";
import { useChatItemPlaces, useMoveItem } from "./chat-items-context";
import { ItemLine } from "./ItemLine";

/**
 * The line of an item the person moved. One in a tab is shown where it is; one in a window is brought back, since a
 * browser may ignore a page that asks for another window to come forward. `onlyLineInChat`: the agent put it in a tab,
 * so that is where it comes back to.
 */
export function MovedItemLine({ item, title, onlyLineInChat }: { item: ChatItem; title: string; onlyLineInChat?: boolean }) {
  const places = useChatItemPlaces();
  const move = useMoveItem({ item, title });
  const key = chatItemKey(item);
  if (places?.windows.has(key)) {
    const bringBack = () => (onlyLineInChat ? void move("panel") : places.bringBack(key));
    return <ItemLine itemKey={key} name={title} where="window" action={{ label: "Bring back", run: bringBack }} />;
  }
  const tab = places?.tabs.get(key);
  const show = () => {
    if (!places || !tab) return;
    places.focusTab(tab.id);
    requestPanelsReveal(places.sessionKey);
  };
  return <ItemLine itemKey={key} name={title} action={{ label: "Show", run: show }} />;
}
