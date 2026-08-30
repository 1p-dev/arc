import type { ErrorShape } from "./types.js";

export const ErrorCodes = {
  NOT_LINKED: "NOT_LINKED",
  NOT_PAIRED: "NOT_PAIRED",
  AGENT_TIMEOUT: "AGENT_TIMEOUT",
  INVALID_REQUEST: "INVALID_REQUEST",
  UNAVAILABLE: "UNAVAILABLE",
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export function errorShape(
  code: ErrorCode,
  message: string,
  opts?: { details?: unknown; retryable?: boolean; retryAfterMs?: number },
): ErrorShape {
  return {
    code,
    message,
    ...opts,
  };
}

/**
 * How a gateway refusal is read back, for every caller that has to turn one
 * into something a person sees.
 *
 * A refusal rides one of two carriers, and both are in use.
 *
 * The frame's own `error` object is what the DISPATCHER sends -- `respond(false,
 * undefined, errorShape(code, message))` for an unknown method, an auth refusal
 * or a handler that threw.
 *
 * A handler that refuses DELIBERATELY answers `respond(false, { error: <code>,
 * message: <sentence> })` instead. That lands in the payload and leaves the
 * frame's error object undefined, and it is the common shape: the operator
 * RPCs, `agent-tags.*`, `workspace.mount.resync` on a missing mount, and every
 * flow-runtime method (`flow.runs.clear` unscoped, whose sentence names the
 * scopes to pass and says nothing was deleted) all answer this way.
 *
 * Reading only the frame's object dropped every one of those sentence on the
 * floor, in two separate readers: `gateway/client.ts` showed CLI callers
 * "unknown error", and `gateway/server-plugins.ts` showed a plugin subagent
 * `Gateway method "x" failed.` -- while "unknown method" came through both.
 * This is the one rule, so the next reader does not have to rediscover it.
 * It sits beside `errorShape` deliberately: that function BUILDS the frame's
 * error object and this one READS a refusal back, and a new file would have
 * cost every seam whose graph reaches either reader an extra module. It only reads what was already being sent; nothing about what the server
 * writes moves.
 *
 * The frame's object wins where both are present. No handler sends both today
 * -- every `errorShape` site passes `undefined` as the payload -- so the order
 * is unobservable on every shape the tree actually produces, and it is chosen
 * for the shape that does not exist yet: a `respond(false, <data>, <error>)`
 * whose data happened to carry a `message` field would otherwise have that
 * field read as the refusal. The UI reads the payload first
 * (`ui/src/pages/Endpoints.tsx`, `Webhooks.tsx`, `Contacts.tsx`), page by page,
 * against payloads whose shape each page knows; a generic reader cannot.
 */

export type GatewayRefusalShape = {
  code?: string;
  message?: string;
  details?: unknown;
};

export function resolveGatewayErrorShape(
  frameError: GatewayRefusalShape | undefined,
  payload: unknown,
  fallbackMessage = "unknown error",
): GatewayRefusalShape {
  const trimmed = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim().length > 0 ? value : undefined;

  const frameMessage = trimmed(frameError?.message);
  const frameCode = trimmed(frameError?.code);
  const body =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as { error?: unknown; message?: unknown })
      : undefined;
  const bodyMessage = trimmed(body?.message);
  const bodyError = trimmed(body?.error);

  // `error` beside a `message` is a code (`mount_point_not_found`,
  // `flow_runtime_error`). Alone it is the sentence itself (`agent-tags.set`
  // answers a bare `{ error: "missing agentId" }`), so it is never promoted to
  // a code -- a sentence in the code field reads as a protocol error code and
  // is not one.
  const code = frameCode ?? (bodyMessage ? bodyError : undefined);
  const message = frameMessage ?? bodyMessage ?? bodyError;

  return {
    ...(code !== undefined && { code }),
    message: message ?? fallbackMessage,
    // Keep the structured refusal when the payload is what carried it: a JSON
    // caller then still has the code and any fields beside it.
    details: frameError?.details ?? (frameMessage === undefined && body ? payload : undefined),
  };
}
