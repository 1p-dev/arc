/**
 * A `fetch` that signs every request with this instance's identity for ONE
 * operator-approved destination, and refuses everything else.
 *
 * WHAT HAPPENS ON EVERY REQUEST, in this order, and a refusal at any step
 * means nothing is signed and nothing is sent:
 *
 *   1. The destination is resolved from the live config (`destinations.ts`):
 *      configured, enabled, a known profile, the request's whole origin and
 *      an allowed path. The destination id is bound when the fetch is made, by
 *      the operator's config (an MCP server) or by the tool's own lookup; the
 *      agent never supplies a URL that is trusted as a destination.
 *   2. This instance's identity is loaded, fresh, so a rotated key is used by
 *      the very next request.
 *   3. Headers this facility owns are dropped from what the caller sent: the
 *      signature headers (the library APPENDS to an existing `Signature`, so a
 *      caller's would ride along under ours), the digest, and credentials,
 *      which a signed request has no use for.
 *   4. The request is signed under the destination's profile, over the exact
 *      bytes that are then sent.
 *   5. It goes out through the one guarded transport (`a2a/outbound-fetch.ts`):
 *      the origin pinned, public addresses only, DNS pinned, no redirects,
 *      capped in time and size.
 *
 * THE KEY NEVER LEAVES THIS FUNCTION. It is read from the identity file into
 * the signer and nowhere else: not into a header, a log line, an error or a
 * return value. What is logged per request is the destination id, the
 * method, the path (no query), the status and the time to the response's
 * headers, as `evt=signed-request`; a refusal is `evt=signed-request-refused`
 * with its reason.
 */

import { loadA2aInstanceIdentity, type A2aIdentityResult } from "../a2a/identity.js";
import { A2aOutboundBlockedError, createA2aGuardedFetch, type A2aOutboundCaps } from "../a2a/outbound-fetch.js";
import { loadConfig } from "../config/config.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { signRequestWithProfile } from "../infra/http-message-signatures.js";
import type { LookupFn } from "../infra/net/ssrf.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import {
  resolveSignedRequestTarget,
  SignedRequestRefusedError,
  type SignedRequestRefusalReason,
} from "./destinations.js";

export const SIGNED_REQUEST_EVENT = "signed-request";
export const SIGNED_REQUEST_REFUSED_EVENT = "signed-request-refused";

const log = createTaggedLogger(createSubsystemLogger("signed-requests"), "signed-requests");

/**
 * Headers the caller may not set. The signature, its input and the digest are
 * this facility's; `authorization`, `proxy-authorization` and `cookie` are
 * credentials, and a request authenticated by signature carries none; `host`
 * and `content-length` are the transport's.
 */
const OWNED_HEADERS = new Set([
  "signature",
  "signature-input",
  "content-digest",
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
]);

const SIGNABLE_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

/**
 * What one signed exchange may spend. A minute, because an MCP tool call on
 * the other side may do real work before it answers; four megabytes, because a
 * tool's JSON result or a version record is kilobytes and an answer far past
 * that is not one this instance should hold.
 */
export const SIGNED_REQUEST_CAPS: A2aOutboundCaps = { totalMs: 60_000, maxBytes: 4 * 1024 * 1024 };

/** Who caused the request, for the log line. */
export type SignedRequestVia = "mcp" | "tool";

export type SignedDestinationFetchParams = {
  destinationId: string;
  via: SignedRequestVia;
  caps?: A2aOutboundCaps;
  loadConfig?: () => PlayerOneConfig;
  loadIdentity?: () => A2aIdentityResult;
  /** Only for a test: handed INTO the guard, which still applies every check. */
  fetchImpl?: typeof fetch;
  /** Only for a test that plays DNS: handed into the guard. */
  lookupFn?: LookupFn;
  now?: () => number;
};

function refuse(
  params: SignedDestinationFetchParams,
  reason: SignedRequestRefusalReason,
  method: string,
  path: string,
): never {
  log.warn({
    evt: SIGNED_REQUEST_REFUSED_EVENT,
    destination: params.destinationId,
    via: params.via,
    method,
    path,
    reason,
  });
  throw new SignedRequestRefusedError(reason);
}

/** The path for a log line: the pathname only, never the query, and bounded. */
function loggablePath(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    return pathname.length > 200 ? `${pathname.slice(0, 200)}...` : pathname;
  } catch {
    return "(unparseable)";
  }
}

export function createSignedDestinationFetch(params: SignedDestinationFetchParams): typeof fetch {
  const now = params.now ?? Date.now;
  const readConfig = params.loadConfig ?? loadConfig;
  const readIdentity = params.loadIdentity ?? (() => loadA2aInstanceIdentity());

  const signedFetch = async function signedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    let request: Request;
    try {
      request = new Request(input as RequestInfo, init);
    } catch {
      // A method fetch will not send, or credentials in the URL: refused as
      // a request, before anything else is read.
      const method = typeof init?.method === "string" ? init.method.toUpperCase().slice(0, 16) : "GET";
      refuse(params, "invalid_request", method, "(unparsed)");
    }
    const method = request.method.toUpperCase();
    const path = loggablePath(request.url);
    if (!SIGNABLE_METHODS.has(method)) {
      refuse(params, "invalid_request", method, path);
    }
    const resolved = resolveSignedRequestTarget({
      config: readConfig(),
      destinationId: params.destinationId,
      url: request.url,
    });
    if (!resolved.ok) {
      refuse(params, resolved.reason, method, path);
    }
    const target = resolved.target;
    const identity = readIdentity();
    if (!identity.ok) {
      refuse(params, "identity_unavailable", method, path);
    }

    const body = new Uint8Array(await request.arrayBuffer());
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (!OWNED_HEADERS.has(lower)) {
        headers[lower] = value;
      }
    });
    const url = target.url.toString();
    const signedHeaders = await signRequestWithProfile(target.profile, {
      method,
      url,
      body,
      contentType: headers["content-type"],
      keyId: identity.identity.keyId,
      privateKeyPem: identity.identity.privateKeyPem,
      headers,
      now,
    });

    const guarded = createA2aGuardedFetch({
      destination: { origin: target.origin, personApprovedOrigin: false },
      caps: params.caps ?? SIGNED_REQUEST_CAPS,
      auditContext: "signed-request",
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      ...(params.lookupFn ? { lookupFn: params.lookupFn } : {}),
    });
    const startedAt = now();
    let response: Response;
    try {
      response = await guarded(url, {
        method,
        headers: signedHeaders,
        body: method === "GET" || method === "HEAD" ? undefined : body,
        redirect: "manual",
        signal: request.signal,
      });
    } catch (error) {
      if (error instanceof A2aOutboundBlockedError) {
        refuse(params, "destination_not_reachable", method, path);
      }
      log.warn({
        evt: SIGNED_REQUEST_EVENT,
        destination: params.destinationId,
        via: params.via,
        method,
        path,
        status: "error",
        ms: now() - startedAt,
        error: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
    log.info({
      evt: SIGNED_REQUEST_EVENT,
      destination: params.destinationId,
      via: params.via,
      method,
      path,
      status: response.status,
      ms: now() - startedAt,
    });
    return response;
  };
  // `typeof fetch` carries `preconnect` in some lib typings; nothing is warmed
  // ahead of the checks above.
  return Object.assign(signedFetch, { preconnect: () => {} });
}
