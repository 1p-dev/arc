/**
 * Whether a card belongs to a chat, for a card tab (private-repo/1p/plans/panels/ phase 3,
 * ruling 45): a tab may show only a card its own chat showed. The cards
 * runtime registers the lookup when it is installed (`ui-cards/index.ts`), so
 * panels and cards do not import each other. Before it is installed no card
 * belongs anywhere, and a card tab is refused.
 */
type CardOwnerLookup = (uiId: string, sessionKey: string) => boolean;

let lookup: CardOwnerLookup | null = null;

export function setCardOwnerLookup(next: CardOwnerLookup | null): void {
  lookup = next;
}

export function cardBelongsToSession(uiId: string, sessionKey: string): boolean {
  return lookup ? lookup(uiId, sessionKey) : false;
}
