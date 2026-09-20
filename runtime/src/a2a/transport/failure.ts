/**
 * Whether a request that did not come back was ever received, and the one rule
 * that decides it.
 *
 * `docs/conversations.md` forbids declaring success from an HTTP write and
 * forbids a reconnect duplicating a turn. Those two pull in opposite directions
 * and the tie is broken here: a send whose fate is unknown is `uncertain`,
 * which a caller reconciles against the peer's task state, and only a failure
 * that PROVES the request never reached the peer is `peer_unreachable`, which a
 * caller may resend.
 *
 * SO THE DEFAULT IS UNCERTAIN, NOT UNREACHABLE. A code this build has never met
 * falls to `uncertain`, because the cost of the two mistakes is not symmetric:
 * calling an accepted message unreachable duplicates somebody's turn on another
 * machine, while calling a lost connection uncertain costs one reconciliation.
 *
 * The proven-never-arrived set is deliberately small and explicit: name
 * resolution, connection refusal, an unreachable route, a connect timeout and a
 * TLS handshake that never completed. Everything after the request bytes have
 * been written -- a socket reset, a header or body timeout, an abort -- may have
 * been processed on the other side.
 */

import type { A2aTransportRefusal } from "./types.js";

/**
 * The failure codes that prove the peer never saw the request.
 *
 * Node reports a connection failure as `TypeError: fetch failed` whose `cause`
 * carries the real code, which is why this list is of CAUSE codes and why the
 * reader below walks the cause chain rather than reading the outer error.
 */
export const A2A_NEVER_ARRIVED_CODES: ReadonlySet<string> = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EHOSTDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
]);

/** The code out of an error or any of its causes, when there is one. */
export function readA2aFailureCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; current && depth < 8; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code) {
      return code;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** What one call actually observed. Filled in by the transport's own fetch. */
export type A2aCallObservation = {
  /** The status of a response that did come back. */
  status?: number;
  /** True once the peer answered anything at all, whatever the status. */
  answered: boolean;
};

export type A2aCallFailure =
  | { kind: "refused"; reason: A2aTransportRefusal; detail: string }
  | { kind: "uncertain"; detail: string };

function describe(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const code = readA2aFailureCode(error);
  const cause = error.cause;
  const causeText = cause instanceof Error ? `: ${cause.message}` : "";
  return `${error.message}${causeText}${code ? ` (${code})` : ""}`;
}

/**
 * Classify one failed call.
 *
 * A status that came back is the strongest evidence there is: 4xx means the
 * peer decided, 5xx means something in front of it or inside it broke AFTER
 * receiving the request, which is exactly the uncertain case. With no status,
 * only a proven-never-arrived code escapes `uncertain`.
 */
export function classifyA2aCallFailure(error: unknown, observed: A2aCallObservation): A2aCallFailure {
  const detail = describe(error);
  if (observed.answered && typeof observed.status === "number") {
    if (observed.status >= 400 && observed.status < 500) {
      return { kind: "refused", reason: "peer_refused", detail };
    }
    // A 5xx is not a refusal: a gateway in front of an instance that accepted
    // the message answers 502 or 504 just as readily as a broken handler does.
    return { kind: "uncertain", detail };
  }
  const code = readA2aFailureCode(error);
  if (code && A2A_NEVER_ARRIVED_CODES.has(code)) {
    return { kind: "refused", reason: "peer_unreachable", detail };
  }
  return { kind: "uncertain", detail };
}
