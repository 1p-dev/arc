import { ErrorCodes, errorShape, type ErrorShape } from "./protocol/index.js";

/** `details.reason` of a send refused because the chat could not start, or go on, where it is meant to run. */
const CHAT_START_REFUSED_REASON = "chat_start_refused";

/**
 * The answer to a send whose chat `openHarnessAgentChat` refused: no model was asked. The row recorded for it carries
 * `startRefused`, and the web chat shows that row's reason alone. A refusal of what was picked with the message brings
 * its own `details`, and no row is recorded for it (`sessions/picked-model-refused.ts`).
 */
export function chatStartRefusedError(message: string, details?: Record<string, unknown>): ErrorShape {
  return errorShape(ErrorCodes.INVALID_REQUEST, message, { details: details ?? { reason: CHAT_START_REFUSED_REASON } });
}

export function isChatStartRefused(details: Record<string, unknown> | undefined): boolean {
  return details?.reason === CHAT_START_REFUSED_REASON;
}
