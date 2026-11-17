import type { ServerResponse } from "node:http";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { ProviderResponsesForward } from "../plugins/types.js";
import { poolLimitAnswer, type PoolLimit } from "./harness-pool/answer.js";
import type { Refusal } from "./harness-pool/limit-signal.js";
import type { ProtocolProxyModel } from "./protocol-proxy-inference.js";
import { isRelayedResponseHeader, refusalForCaller } from "./protocol-proxy-responses-wire.js";
import type { StreamWriter } from "./protocol-proxy-stream-writer.js";

const log = createSubsystemLogger("gateway/protocol-proxy-responses-forward");

/**
 * What the Responses forward (`protocol-proxy-responses-forward.ts`) answers when no account served the call: the
 * pool's own limit, or the upstream's last refusal.
 */

/**
 * The pool's own answer, when it has no account to serve until one returns: 429 with the reset in `Retry-After`, in
 * the error shape this wire's refusals take (`refusalForCaller`'s), or the provider's own words for a spent window
 * (`ProviderResponsesForward.limitAnswer`), naming the limit and no account.
 */
export function sendLimit(
  res: ServerResponse,
  out: StreamWriter,
  limit: PoolLimit,
  forward: ProviderResponsesForward,
): void {
  const answer = poolLimitAnswer(limit, Date.now());
  let body: Record<string, unknown> = { error: { message: answer.message, type: "rate_limit_error" } };
  try {
    body = forward.limitAnswer?.({ message: answer.message, until: limit.until }) ?? body;
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    log.warn(`responses forward: the provider's limit answer failed: ${name}`);
  }
  res.statusCode = answer.status;
  res.setHeader("content-type", "application/json");
  res.setHeader("retry-after", String(answer.retryAfterSeconds));
  out.write(JSON.stringify(body));
  out.end();
}

/** The upstream's refusal, cleaned for the caller (`refusalForCaller`) and sent whole. */
export function relayRefusal(params: {
  refusal: Refusal;
  res: ServerResponse;
  out: StreamWriter;
  resolved: ProtocolProxyModel;
  forward: ProviderResponsesForward;
}): void {
  const { refusal, res, out, resolved, forward } = params;
  const cleaned = refusalForCaller({ status: refusal.status, text: refusal.body, redact: forward.redactRefusalText });
  if (cleaned.status !== refusal.status || cleaned.replaced) {
    log.warn(`responses forward: upstream ${refusal.status} for ${resolved.id}, answered ${cleaned.status}`);
  }
  res.statusCode = cleaned.status;
  for (const [name, value] of refusal.headers.entries()) {
    if (isRelayedResponseHeader(name, forward)) {
      res.setHeader(name, value);
    }
  }
  // What is sent is JSON, whatever the upstream's own header said.
  res.setHeader("content-type", "application/json");
  out.write(cleaned.text);
  out.end();
}
