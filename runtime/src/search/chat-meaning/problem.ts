/**
 * The back-fill's last failure, kept in memory for the switch's card and
 * cleared by the next round that works, a switch-off or a rebuild. Never
 * persisted: a restart starts with a clean card and the next round says again.
 */
const slot: { message?: string } = {};

export function noteChatMeaningProblem(message: string | undefined): void {
  slot.message = message;
}

export function chatMeaningProblem(): string | undefined {
  return slot.message;
}
