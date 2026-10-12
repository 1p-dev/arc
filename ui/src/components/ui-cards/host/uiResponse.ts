/**
 * The envelope a card press adds to the chat's `agent` send (DESIGN.md 5, BUILD.md S5).
 *
 * The browser sends a press through the same call as text: `gateway.request("agent",
 * { message, agentId, sessionKey, idempotencyKey, ... })` in `useChatSync`'s
 * `sendImmediate`. The envelope rides beside those parameters; a text send has no
 * `uiResponse` key at all, so its shape does not change.
 */
export type UiResponseEnvelope = {
  uiId: string;
  round: number;
  revision: number;
  action: string;
  values?: Record<string, unknown>;
  /** The pressed control's declared context, resolved against its row: which row's button (chat/pressContext.ts). */
  context?: Record<string, unknown>;
  idempotencyKey: string;
};

/** The request parameters with the envelope beside them, or untouched when there is none. */
export function withUiResponse<P extends Record<string, unknown>>(params: P, uiResponse: UiResponseEnvelope): P & { uiResponse: UiResponseEnvelope };
export function withUiResponse<P extends Record<string, unknown>>(params: P, uiResponse: undefined): P;
export function withUiResponse<P extends Record<string, unknown>>(
  params: P,
  uiResponse: UiResponseEnvelope | undefined,
): P | (P & { uiResponse: UiResponseEnvelope });
export function withUiResponse<P extends Record<string, unknown>>(
  params: P,
  uiResponse: UiResponseEnvelope | undefined,
): P | (P & { uiResponse: UiResponseEnvelope }) {
  return uiResponse ? { ...params, uiResponse } : params;
}
