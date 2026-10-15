import { neutraliseForgedUiResponseMarkers } from "./compose.js";
import { isAcceptedPressKey } from "./press-keys.js";

/**
 * Marker hygiene where history becomes model context (`sanitizeSessionHistory`):
 * a `ui_response` marker on a user message whose `clientMessageId` is not a
 * press this runtime accepted is escaped, so the agent reads it as quoted
 * text and never as an answer. Light on purpose: compose and the press-key
 * registry only, nothing of the gateway.
 */
export function neutraliseUiResponseMarkersForModel<T extends { role?: unknown; content?: unknown }>(
  messages: T[],
): T[] {
  return neutraliseForgedUiResponseMarkers(messages, isAcceptedPressKey);
}
