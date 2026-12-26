/**
 * The gateway's pins methods, for the operator's own surfaces (the chat
 * settings modal's Pinned items tab shows and manages them: operator,
 * 2026-11-10): `pins.list` (READ), `pins.add` and `pins.remove` (ADMIN). Thin
 * callers of `pins-service.ts`, the one implementation; the caller is an
 * operator connection, so a pin made here is recorded as the operator's and
 * any session may be named. `pins.list` also answers with the limits and
 * where files and texts can come from (`pins-operator-view.ts`).
 *
 * A malformed param is an `INVALID_REQUEST` frame; a session the store does
 * not hold, or a pin the service refuses, is an answer `{ ok: false, code,
 * message }`, as `journal.*` answers.
 */
import { loadConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { ErrorCodes, errorShape } from "../../gateway/protocol/index.js";
import { invalidRequest, readRequestParams, readSessionKeyParam } from "../../gateway/server-methods/request-params.js";
import type { GatewayRequestHandlers } from "../../gateway/server-methods/types.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import { isA2aSessionKeyShape } from "../../sessions/session-key-utils.js";
import { OPERATOR_PINNER, PIN_KINDS, type PinKind, readPinTriggers } from "../../sessions/session-pins.js";
import { pinsOperatorView } from "./pins-operator-view.js";
import { addPin, listPins, type PinContext, removePin, updatePinTriggers } from "./pins-service.js";

export const PINS_RPC_METHODS = {
  list: "pins.list",
  add: "pins.add",
  update: "pins.update",
  remove: "pins.remove",
} as const;

const PARAMS: Record<string, ReadonlySet<string>> = {
  [PINS_RPC_METHODS.list]: new Set(["sessionKey"]),
  [PINS_RPC_METHODS.add]: new Set(["sessionKey", "kind", "value", "triggers"]),
  [PINS_RPC_METHODS.update]: new Set(["sessionKey", "id", "triggers"]),
  [PINS_RPC_METHODS.remove]: new Set(["sessionKey", "id"]),
};

type Handler = GatewayRequestHandlers[string];

/**
 * Read the params and the session, then run the service as the operator. A
 * session the store does not hold is an answer, as a refusal is.
 */
function handler(
  method: string,
  run: (params: Record<string, unknown>, ctx: PinContext, entry: SessionEntry) => Promise<{ ok: boolean }> | string,
): Handler {
  return async ({ params: raw, respond }) => {
    const params = readRequestParams(raw, PARAMS[method] ?? new Set(), method);
    if (!params.ok) {
      return invalidRequest(respond, params.message);
    }
    const sessionKey = readSessionKeyParam(
      params.value.sessionKey,
      `${method} needs sessionKey: the session the pins are on.`,
    );
    if (!sessionKey.ok) {
      return invalidRequest(respond, sessionKey.message);
    }
    const { entry, canonicalKey } = loadSessionEntry(sessionKey.value);
    if (!entry) {
      return respond(true, { ok: false, code: "unknown_session", message: "No session has that key." });
    }
    const ctx: PinContext = {
      cfg: loadConfig(),
      sessionKey: canonicalKey,
      self: false,
      pinnedBy: OPERATOR_PINNER,
      ownerRuns: !isA2aSessionKeyShape(canonicalKey) && entry.ownerAuthority === true,
      now: Date.now(),
    };
    try {
      const result = run(params.value, ctx, entry);
      if (typeof result === "string") {
        return invalidRequest(respond, result);
      }
      const answer = await result;
      respond(true, answer.ok ? answer : { ...answer, code: "refused" });
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
      );
    }
  };
}

export function createPinsHandlers(): GatewayRequestHandlers {
  return {
    [PINS_RPC_METHODS.list]: handler(PINS_RPC_METHODS.list, async (_params, ctx, entry) => {
      const listed = await listPins(ctx);
      return listed.ok ? { ...listed, ...pinsOperatorView(ctx.cfg, ctx.sessionKey, entry) } : listed;
    }),
    [PINS_RPC_METHODS.add]: handler(PINS_RPC_METHODS.add, ({ kind, value, triggers }, ctx) => {
      if (!PIN_KINDS.includes(kind as PinKind) || typeof value !== "string" || !value) {
        return "pins.add needs kind (file, text, skill or tool) and value.";
      }
      const parsedTriggers = readPinTriggers(triggers, kind as PinKind);
      if (!parsedTriggers.ok) {
        return parsedTriggers.message;
      }
      return addPin(ctx, {
        kind: kind as PinKind,
        value,
        ...(parsedTriggers.specified ? { triggers: parsedTriggers.triggers } : {}),
      });
    }),
    [PINS_RPC_METHODS.update]: handler(PINS_RPC_METHODS.update, ({ id, triggers }, ctx) => {
      if (typeof id !== "string" || !id) {
        return "pins.update needs id: the pin's id from pins.list.";
      }
      const parsedTriggers = readPinTriggers(triggers);
      if (!parsedTriggers.ok || !parsedTriggers.specified) {
        return parsedTriggers.ok
          ? "pins.update needs triggers: an array of trigger names (or [] to clear)."
          : parsedTriggers.message;
      }
      return updatePinTriggers(ctx, id, parsedTriggers.triggers);
    }),
    [PINS_RPC_METHODS.remove]: handler(PINS_RPC_METHODS.remove, ({ id }, ctx) =>
      typeof id === "string" && id ? removePin(ctx, id) : "pins.remove needs id: the pin's id from pins.list.",
    ),
  };
}
