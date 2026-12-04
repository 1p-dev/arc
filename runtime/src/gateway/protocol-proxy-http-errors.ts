import type { ServerResponse } from "node:http";
import { anthropicErrorBody } from "./anthropic-wire.js";
import { sendJson } from "./http-common.js";
import type { ProtocolProxyWire } from "./protocol-proxy-endpoints.js";
import { geminiErrorBody } from "./protocol-proxy-google-wire.js";

function openAiErrorTypeForStatus(status: number): string {
  switch (status) {
    case 400:
    case 401:
    case 405:
    case 413:
      return "invalid_request_error";
    case 403:
      return "permission_error";
    case 404:
      return "not_found_error";
    case 429:
      return "rate_limit_error";
    case 503:
      return "overloaded_error";
    default:
      return "api_error";
  }
}

/**
 * A wrapper-level failure, in the protocol the caller speaks.
 *
 * A caller that reached the wrong path, or presented no key, has not got far
 * enough for a handler to answer, so the shaping happens here -- and it must
 * follow the endpoint, because an Anthropic client parsing an OpenAI error
 * envelope sees an unrecognised body and reports nothing useful. `wire` is
 * absent only before an endpoint has been matched at all.
 */
export function sendProtocolError(
  res: ServerResponse,
  status: number,
  message: string,
  opts?: { retryAfterMs?: number; wire?: ProtocolProxyWire },
): void {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  if (opts?.retryAfterMs && opts.retryAfterMs > 0) {
    res.setHeader("Retry-After", String(Math.ceil(opts.retryAfterMs / 1000)));
  }
  if (opts?.wire === "anthropic") {
    sendJson(res, status, anthropicErrorBody(status, message));
    return;
  }
  if (opts?.wire === "google") {
    sendJson(res, status, geminiErrorBody(status, message));
    return;
  }
  sendJson(res, status, {
    error: { message, type: openAiErrorTypeForStatus(status) },
  });
}
