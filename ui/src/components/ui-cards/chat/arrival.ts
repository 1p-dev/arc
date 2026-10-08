/**
 * Whether a card enters the chat with the short move (DECISIONS 41): only a
 * card that appears after the page loaded, and only the first time this page
 * draws it. A reply that began after this module was evaluated is new to the
 * person, and its card enters; a reply already in the transcript at load is
 * drawn at rest. The clock is the browser's; the reply's `createdAt` is the
 * runtime's for a durable row and the browser's for the streaming one, and a
 * few seconds of skew only ever moves a card from one side to the other.
 *
 * The chat remounts every card already in it when a later turn starts, so a
 * creation time alone would replay each card's entrance then. The page
 * remembers the cards it has drawn, by tool call and by card id, and a later
 * mount of one of them draws it at rest.
 */
export const CHAT_LOADED_AT = Date.now();

export function arrivedAfterLoad(createdAt: Date | undefined, loadedAt: number = CHAT_LOADED_AT): boolean {
  if (!(createdAt instanceof Date)) return false;
  const at = createdAt.getTime();
  return Number.isFinite(at) && at > loadedAt;
}

/** The cards this page has drawn, by tool call id and by card id. */
const drawn = new Set<string>();

type Keys = readonly (string | null | undefined)[];

/** Whether a mount of this card enters with the move: never once the page has drawn it, else when it arrived after load. */
export function entersWithMove(keys: Keys, createdAt: Date | undefined, loadedAt: number = CHAT_LOADED_AT): boolean {
  if (keys.some((key) => key && drawn.has(key))) return false;
  return arrivedAfterLoad(createdAt, loadedAt);
}

/** Remember that the page has drawn this card: called once its record is in. */
export function markDrawn(keys: Keys): void {
  for (const key of keys) if (key) drawn.add(key);
}

/** Tests only: forget every card drawn. */
export function resetDrawnForTest(): void {
  drawn.clear();
}
