/**
 * Whether a card arrived after the chat loaded (DECISIONS 41): a reply that
 * began after this module was evaluated is new to the person, and its card
 * enters with the short move; a reply already in the transcript at load is
 * drawn at rest. The clock is the browser's; the reply's `createdAt` is the
 * runtime's for a durable row and the browser's for the streaming one, and a
 * few seconds of skew only ever moves a card from one side to the other.
 */
export const CHAT_LOADED_AT = Date.now();

export function arrivedAfterLoad(createdAt: Date | undefined, loadedAt: number = CHAT_LOADED_AT): boolean {
  if (!(createdAt instanceof Date)) return false;
  const at = createdAt.getTime();
  return Number.isFinite(at) && at > loadedAt;
}
