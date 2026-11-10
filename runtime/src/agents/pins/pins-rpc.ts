/**
 * The gateway's pins methods, for the operator's own surfaces (the UI will
 * show and manage pins: operator, 2026-11-10): `pins.list` (READ),
 * `pins.add` and `pins.remove` (WRITE). Thin callers of `pins-service.ts`,
 * the one implementation; the caller is an operator connection, so a pin
 * made here is recorded as the operator's and any session may be named.
 *
 * A malformed param is an `INVALID_REQUEST` frame; a session the store does
 * not hold, or a pin the service refuses, is an answer `{ ok: false, code,
 * message }`, as `journal.*` answers.
 */
import { loadConfig } from "../../config/config.js";
import { ErrorCodes, errorShape } from "../../gateway/protocol/index.js";
import type { GatewayRequestHandlers } from "../../gateway/server-methods/types.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import { isWellFormedSessionKey, normalizeSessionKey } from "../../sessions/session-key-utils.js";
import { OPERATOR_PINNER, PIN_KINDS, type PinKind } from "../../sessions/session-pins.js";
import { addPin, listPins, type PinContext, removePin } from "./pins-service.js";

export const PINS_RPC_METHODS = { list: "pins.list", add: "pins.add", remove: "pins.remove" } as const;

const PARAMS: Record<string, readonly string[]> = {
  [PINS_RPC_METHODS.list]: ["sessionKey", "id"],
  [PINS_RPC_METHODS.add]: ["sessionKey", "kind", "value", "title"],
  [PINS_RPC_METHODS.remove]: ["sessionKey", "id"],
};

type Handler = GatewayRequestHandlers[string];
type Respond = Parameters<Handler>[0]["respond"];

function invalid(respond: Respond, message: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

/** The params, or why they are not acceptable. A name the method does not take is counted, never echoed. */
function paramsOf(raw: unknown, method: string): Record<string, unknown> | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return `${method} params must be an object.`;
  }
  const allowed = PARAMS[method] ?? [];
  const params = raw as Record<string, unknown>;
  if (Object.keys(params).some((key) => !allowed.includes(key))) {
    return `${method} takes ${allowed.join(", ")}.`;
  }
  const key =
    typeof params.sessionKey === "string" && params.sessionKey.length <= 512
      ? normalizeSessionKey(params.sessionKey)
      : "";
  return isWellFormedSessionKey(key) ? params : `${method} needs sessionKey: the session the pins are on.`;
}

/** The operator acting on the named session, or undefined when the store does not hold it. */
function operatorContext(sessionKey: string): PinContext | undefined {
  const { entry, canonicalKey } = loadSessionEntry(sessionKey);
  if (!entry) {
    return undefined;
  }
  return {
    cfg: loadConfig(),
    sessionKey: canonicalKey,
    self: false,
    pinnedBy: OPERATOR_PINNER,
    ownerRuns: entry.ownerAuthority === true,
    now: Date.now(),
  };
}

function handler(
  method: string,
  run: (params: Record<string, unknown>, ctx: PinContext) => Promise<{ ok: boolean }>,
): Handler {
  return async ({ params: raw, respond }) => {
    const params = paramsOf(raw, method);
    if (typeof params === "string") {
      return invalid(respond, params);
    }
    const ctx = operatorContext(String(params.sessionKey));
    if (!ctx) {
      return respond(true, { ok: false, code: "unknown_session", message: "No session has that key." });
    }
    try {
      const result = await run(params, ctx);
      respond(true, result.ok ? result : { ...result, code: "refused" });
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
      );
    }
  };
}

const optionalString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

export function createPinsHandlers(): GatewayRequestHandlers {
  return {
    [PINS_RPC_METHODS.list]: handler(PINS_RPC_METHODS.list, (params, ctx) => listPins(ctx, optionalString(params.id))),
    [PINS_RPC_METHODS.add]: async (options) => {
      const raw = options.params as Record<string, unknown> | undefined;
      if (!PIN_KINDS.includes(raw?.kind as PinKind) || typeof raw?.value !== "string" || !raw.value) {
        return invalid(options.respond, "pins.add needs kind (file, text, skill or tool) and value.");
      }
      await handler(PINS_RPC_METHODS.add, (params, ctx) =>
        addPin(ctx, {
          kind: params.kind as PinKind,
          value: String(params.value),
          ...(optionalString(params.title) ? { title: optionalString(params.title) } : {}),
        }),
      )(options);
    },
    [PINS_RPC_METHODS.remove]: handler(PINS_RPC_METHODS.remove, (params, ctx) =>
      typeof params.id === "string" && params.id
        ? removePin(ctx, params.id)
        : Promise.resolve({ ok: false, message: "pins.remove needs id: the pin's id from pins.list." }),
    ),
  };
}
