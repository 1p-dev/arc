import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import type { GatewayClient, GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { isWellFormedSessionKey, normalizeSessionKey } from "../sessions/session-key-utils.js";
import type { CardEditsService } from "./card-edits.js";

/**
 * `ui.cards.saveValues { sessionKey, uiId, round, revision, values }`, WRITE: what the person typed into an open card,
 * saved by the chat about two seconds after they stop typing, so the agent can read it (`card-edits.ts`, which holds
 * every rule). A refusal is an answer, `{ ok: false, code, message }`, as the panels' writes are, so the page can tell
 * a card that moved on from a save that failed; only a missing or malformed session key is a request error.
 */

export const UI_CARDS_SAVE_VALUES_METHOD = "ui.cards.saveValues";

function readSessionKey(raw: unknown): string {
  const value = (raw as { sessionKey?: unknown } | null)?.sessionKey;
  if (typeof value !== "string") {
    return "";
  }
  const folded = normalizeSessionKey(value);
  return isWellFormedSessionKey(folded) ? folded : "";
}

export function createUiCardsSaveHandlers(params: {
  edits: () => CardEditsService | null;
  /** Is the connection the operator's own chat UI (`index.ts` `isOperatorChatConnection`)? */
  operatorChat: (client: GatewayClient | null | undefined) => boolean;
}): GatewayRequestHandlers {
  return {
    [UI_CARDS_SAVE_VALUES_METHOD]: async ({ params: raw, respond, client }) => {
      const edits = params.edits();
      if (!edits) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "UI cards are not installed on this runtime."));
        return;
      }
      const sessionKey = readSessionKey(raw);
      if (!sessionKey) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "sessionKey is required"));
        return;
      }
      respond(true, edits.save({ raw, sessionKey, operatorChat: params.operatorChat(client) }));
    },
  };
}
