// Per-endpoint inbound-webhook authentication (Plan 04, slice 2.2).
//
// Pure decision functions for authenticating a request against a single
// `webhook_endpoints` row's `auth` + `ipAllowlist`. No I/O, no DB, no req/res --
// so they unit-test cleanly (easyclaw vitest). The gateway /hooks handler
// (slice 2.3) calls `authenticateEndpoint` for agent/runtime-created endpoints,
// which carry their OWN secret (path-as-secret name, HMAC signature, or a
// per-endpoint bearer) rather than the shared gateway hooks token.
//
// Fail-CLOSED throughout (unlike Phase 1's fail-open registry seam): a
// misconfigured endpoint (hmac/bearer with no secret, unknown mode) is REJECTED,
// never allowed through. CIDR allowlist is enforced for every mode.
//
// HMAC port note: mirrors the plugin's verifyHmacIfConfigured (flow_trigger
// branch) but keyed off WebhookAuth.secretRef (an env-var NAME, never the secret
// itself). timingSafeEqual throws on length mismatch, so we length-guard first.

import { createHmac, timingSafeEqual } from "node:crypto";
import { safeEqualSecret } from "../security/secret-equal.js";
import { isIpInCidr } from "../shared/net/ip.js";
import type { WebhookAuth, WebhookEndpoint } from "./webhook-endpoints.js";

export type AuthOk = { ok: true };
export type AuthFail = { ok: false; status: number; reason: string };
export type EndpointAuthResult = AuthOk | AuthFail;

// Only these HMAC algorithms are honoured. The algorithm is operator/agent-set
// at creation (never client-chosen), but allowlisting still rejects typos and
// keeps the surface to vetted digests rather than whatever createHmac accepts.
const ALLOWED_HMAC_ALGORITHMS = new Set(["sha1", "sha256", "sha512"]);

/**
 * Is `clientIp` permitted by `allowlist`? An empty/absent allowlist means no
 * restriction (allow all). A non-empty allowlist with no resolvable client IP is
 * DENIED (fail-closed). Entries may be exact IPs or CIDR ranges (v4/v6).
 */
export function ipAllowed(
  clientIp: string | null | undefined,
  allowlist: string[] | null | undefined,
): boolean {
  if (!allowlist || allowlist.length === 0) {
    return true;
  }
  if (!clientIp) {
    return false;
  }
  return allowlist.some((cidr) => isIpInCidr(clientIp, cidr));
}

/**
 * Verify an HMAC signature over the RAW request body. `auth.secretRef` is the
 * NAME of an env var holding the secret; if it is unset (no ref) or the env var
 * is empty, the endpoint is INERT and the request is rejected (fail-closed) --
 * an operator must set the secret to arm it. Supports the common
 * "<algo>=<hex>" provider prefix (e.g. GitHub's "sha256=...").
 */
export function verifyWebhookHmac(params: {
  auth: WebhookAuth;
  rawBody: Buffer;
  headers: Record<string, string>;
  env?: NodeJS.ProcessEnv;
}): { ok: true } | { ok: false; reason: string } {
  const { auth, rawBody, headers } = params;
  const env = params.env ?? process.env;
  const secretRef = typeof auth.secretRef === "string" && auth.secretRef ? auth.secretRef : null;
  if (!secretRef) {
    return { ok: false, reason: "hmac endpoint has no secretRef configured" };
  }
  const secret = env[secretRef]; // secret-scan-ok: env var lookup by name, not a literal secret
  if (!secret) {
    return { ok: false, reason: `signing secret env var ${secretRef} is unset on the gateway` };
  }
  const headerName = (
    typeof auth.signingHeader === "string" && auth.signingHeader
      ? auth.signingHeader
      : "x-webhook-signature"
  ).toLowerCase();
  const algorithm =
    typeof auth.signingAlgorithm === "string" && auth.signingAlgorithm
      ? auth.signingAlgorithm
      : "sha256";
  if (!ALLOWED_HMAC_ALGORITHMS.has(algorithm)) {
    return { ok: false, reason: `unsupported signing algorithm: ${algorithm}` };
  }
  const provided = headers[headerName];
  if (!provided) {
    return { ok: false, reason: `missing signature header ${headerName}` };
  }
  const providedHex = provided.startsWith(`${algorithm}=`)
    ? provided.slice(algorithm.length + 1)
    : provided;
  let expectedHex: string;
  try {
    expectedHex = createHmac(algorithm, secret).update(rawBody).digest("hex");
  } catch (err) {
    return { ok: false, reason: `hmac_compute_failed_${algorithm}: ${(err as Error).message}` };
  }
  // timingSafeEqual requires equal-length buffers and throws otherwise; also a
  // non-hex `provided` yields a short/empty buffer -> reject on the length guard.
  const a = Buffer.from(providedHex, "hex");
  const b = Buffer.from(expectedHex, "hex");
  if (a.length === 0 || a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: "hmac_mismatch" };
  }
  return { ok: true };
}

/**
 * Authenticate a request against one endpoint's auth + ipAllowlist. Pure: the
 * caller supplies the already-extracted token / raw body / lowercased headers /
 * client IP. Returns {ok:true} or {ok:false, status, reason} (403 for an IP
 * block, 401 for an auth failure). Modes:
 *   - path: the random endpoint NAME is the secret; a successful registry lookup
 *     by name already proved the caller knew it, so only the CIDR check applies.
 *   - bearer: compare the request bearer to the secret in `auth.secretRef` (env).
 *   - hmac: verify the signature over the raw body (see verifyWebhookHmac).
 * Unknown modes and missing secrets fail closed.
 *
 * CALLER CONTRACT (load-bearing for security):
 *   - `requestName` MUST be the URL path segment the request arrived on, and the
 *     `endpoint` MUST have been resolved via `resolveEndpoint(requestName)` (which
 *     also enforces enabled / not-revoked / not-expired). For path mode the name
 *     IS the secret, so we re-assert `endpoint.name === requestName` here to fail
 *     closed if a caller ever resolves by a non-name key (e.g. getEndpointById).
 *   - `clientIp` MUST be the trusted-proxy-validated client IP from
 *     `resolveRequestClientIp(...)` (gateway/net.ts), or null/undefined if it
 *     cannot be reliably determined. Passing a raw, unvalidated X-Forwarded-For
 *     value would let an attacker spoof the IP and defeat `ipAllowlist`.
 */
export function authenticateEndpoint(params: {
  endpoint: WebhookEndpoint;
  requestName: string;
  token: string | undefined;
  rawBody: Buffer;
  headers: Record<string, string>;
  clientIp: string | null | undefined;
  env?: NodeJS.ProcessEnv;
}): EndpointAuthResult {
  const { endpoint, requestName, token, rawBody, headers, clientIp } = params;
  const env = params.env ?? process.env;

  // Defensive: the row must be the one named by the request path. Guards against
  // a caller that resolved the endpoint by some key other than the request name.
  if (endpoint.name !== requestName) {
    return { ok: false, status: 401, reason: "endpoint_name_mismatch" };
  }

  if (!ipAllowed(clientIp, endpoint.ipAllowlist)) {
    return { ok: false, status: 403, reason: "ip_not_allowed" };
  }

  const mode = endpoint.auth?.mode ?? "path";
  switch (mode) {
    case "path":
      // The random name was the secret; resolution-by-name + the guard above
      // already proved the caller knew it.
      return { ok: true };
    case "bearer": {
      const secretRef =
        typeof endpoint.auth?.secretRef === "string" && endpoint.auth.secretRef
          ? endpoint.auth.secretRef
          : null;
      if (!secretRef) {
        return { ok: false, status: 401, reason: "bearer endpoint has no secretRef configured" };
      }
      const secret = env[secretRef]; // secret-scan-ok: env var lookup by name, not a literal secret
      if (!secret) {
        return { ok: false, status: 401, reason: `bearer secret env var ${secretRef} is unset` };
      }
      if (!token) {
        return { ok: false, status: 401, reason: "missing_authorization" };
      }
      if (!safeEqualSecret(token, secret)) {
        return { ok: false, status: 401, reason: "bearer_mismatch" };
      }
      return { ok: true };
    }
    case "hmac": {
      const r = verifyWebhookHmac({ auth: endpoint.auth, rawBody, headers, env });
      return r.ok ? { ok: true } : { ok: false, status: 401, reason: r.reason };
    }
    default:
      return { ok: false, status: 401, reason: `unsupported auth mode: ${String(mode)}` };
  }
}

/**
 * Whether replay/idempotency protection should apply to this endpoint kind.
 * Default ON for everything except flow_trigger, which legitimately re-fires
 * (its dedup, if any, is Flowdown's concern). See plan section 11.3.
 */
export function replayProtectionEnabled(endpoint: Pick<WebhookEndpoint, "kind">): boolean {
  return endpoint.kind !== "flow_trigger";
}
