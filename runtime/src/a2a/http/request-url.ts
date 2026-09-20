/**
 * The URL an A2A request was addressed to, and whether we answer for it.
 *
 * Two facts the signature depends on and neither of which the handler can
 * guess. `@authority` and `@scheme` are signed, so the verifier has to
 * reconstruct the same URL the peer signed, and it has to reconstruct it
 * SAFELY -- a forwarding header is a claim by whatever sat in front of the
 * process. The reconstruction is the shared one in
 * `../../infra/net/forwarded-request-url.ts`, moved out of the telephony
 * webhooks so this route and section 02's ingress use one guard.
 *
 * The configured origin is `gateway.remote.publicUrl` when the operator set
 * one, because that is already where the instance records the address the
 * outside world reaches it at. Without it there is nothing to check a
 * reconstruction against, and the honest answer is to refuse rather than to
 * accept whatever Host header arrived -- an A2A endpoint that answers for any
 * hostname pointed at it is one CNAME away from verifying a peer's signature
 * for a host the peer never addressed.
 */

import type { IncomingMessage } from "node:http";
import { loadConfig } from "../../config/config.js";
import { reconstructForwardedRequestUrl } from "../../infra/net/forwarded-request-url.js";
import { normalizeA2aOrigin } from "../service.js";

export type A2aOriginResolution =
  | { ok: true; url: string; origin: string }
  | { ok: false; detail: string };

/** The origin this instance answers for, or null when none is configured. */
export function resolveA2aExpectedOrigin(): string | null {
  const cfg = loadConfig() as { gateway?: { remote?: { publicUrl?: unknown } } };
  const configured = cfg.gateway?.remote?.publicUrl;
  return typeof configured === "string" ? normalizeA2aOrigin(configured) : null;
}

/**
 * Reconstruct the request URL and check it against the configured origin.
 *
 * `allowedHosts` is the configured origin's own host, so a forwarding header
 * is believed only when it names the host we already expect. That makes the
 * reconstruction safe and the comparison meaningful at the same time: a proxy
 * may tell us which of OUR names was used, never that we are somebody else.
 */
export function resolveA2aRequestUrl(req: IncomingMessage): A2aOriginResolution {
  const expected = resolveA2aExpectedOrigin();
  if (!expected) {
    return {
      ok: false,
      detail:
        "no A2A origin is configured for this instance (gateway.remote.publicUrl), so a peer's signed authority cannot be checked against anything",
    };
  }
  const host = new URL(expected).host;
  const url = reconstructForwardedRequestUrl(
    { headers: req.headers, url: req.url ?? "/", ...(req.socket?.remoteAddress ? { remoteAddress: req.socket.remoteAddress } : {}) },
    { allowedHosts: [host] },
  );
  const arrived = normalizeA2aOrigin(url);
  if (!arrived || arrived !== expected) {
    return { ok: false, detail: `this instance answers for ${expected}; the request reconstructed as ${arrived ?? "an unreadable origin"}` };
  }
  return { ok: true, url, origin: expected };
}
