/**
 * The browser's own deadline for one gateway request: past it, `request()`
 * gives up and rejects with a `GatewayRequestError` of reason `timeout`.
 */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Why a request got no answer. Thrown by `request()` itself, never for an
 * answer the runtime sent (that resolves, with `ok: false`), so a caller can
 * tell "the runtime said no" from "the runtime said nothing" and word each
 * truthfully: after a timeout or a dropped connection the runtime may still
 * have done the work.
 */
export type GatewayNoAnswerReason = "not_connected" | "connection_lost" | "timeout";

export class GatewayRequestError extends Error {
  readonly reason: GatewayNoAnswerReason;

  constructor(message: string, reason: GatewayNoAnswerReason) {
    super(message);
    this.name = "GatewayRequestError";
    this.reason = reason;
  }
}
