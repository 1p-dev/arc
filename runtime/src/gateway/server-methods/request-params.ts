/**
 * Reading a gateway method's params at the boundary, for the methods that
 * take a plain params object and name a session: `journal.*` and `pins.*`.
 * A malformed request is an `INVALID_REQUEST` error frame naming the field.
 */
import { isWellFormedSessionKey, normalizeSessionKey } from "../../sessions/session-key-utils.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

type Respond = Parameters<GatewayRequestHandlers[string]>[0]["respond"];
export type Checked<T> = { ok: true; value: T } | { ok: false; message: string };

export function invalidRequest(respond: Respond, message: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

/** The params object, or why it is not acceptable. Absent is no params. */
export function readRequestParams(
  raw: unknown,
  allowed: ReadonlySet<string>,
  method: string,
): Checked<Record<string, unknown>> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: {} };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: `${method} params must be an object.` };
  }
  // Counted, never named: a name the caller made up is the caller's text, and
  // the gateway logs an error frame's message when verbose (review of lane C,
  // finding 12). The names it does take are ours to list.
  const unknown = Object.keys(raw).filter((key) => !allowed.has(key)).length;
  return unknown > 0
    ? {
        ok: false,
        message: `${method} does not take ${unknown === 1 ? "one of the parameters" : `${unknown} of the parameters`} it was sent; it takes ${[...allowed].join(", ")}.`,
      }
    : { ok: true, value: raw as Record<string, unknown> };
}

/** A session key param, folded to its stored spelling; `required` says what it names when it is missing. */
export function readSessionKeyParam(raw: unknown, required: string): Checked<string> {
  if (raw === undefined) {
    return { ok: false, message: required };
  }
  const folded = typeof raw === "string" && raw.length <= 512 ? normalizeSessionKey(raw) : "";
  return isWellFormedSessionKey(folded)
    ? { ok: true, value: folded }
    : { ok: false, message: "sessionKey must name a session." };
}
