import { readShowTabId, readUiId } from "@/components/ui-cards/chat/UiCardEntry";

type Message = { content: unknown };

/** The cards each message shows, and whether the agent put each in a tab. Worked out once for a message as it is. */
const shownByMessage = new WeakMap<object, ReadonlyMap<string, boolean>>();

function cardsShown(message: Message): ReadonlyMap<string, boolean> {
  const known = shownByMessage.get(message);
  if (known) return known;
  const cards = new Map<string, boolean>();
  for (const part of Array.isArray(message.content) ? message.content : []) {
    if (part?.type !== "tool-call" || part.toolName !== "ui_show") continue;
    const uiId = readUiId(part.result);
    if (uiId) cards.set(uiId, readShowTabId(part.result) !== null);
  }
  shownByMessage.set(message, cards);
  return cards;
}

/** Whether the agent showed this card in a tab rather than in its reply; null when the call is not loaded. */
export function agentShowedCardInTab(messages: readonly Message[], uiId: string): boolean | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const inTab = cardsShown(messages[index]).get(uiId);
    if (inTab !== undefined) return inTab;
  }
  return null;
}
