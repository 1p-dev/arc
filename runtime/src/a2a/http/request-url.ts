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
 * The configured origin comes from the environment names the runtime already
 * uses for "where can this instance be reached" (`EASY_GATEWAY_PUBLIC_URL` and
 * its siblings, the same list the auth service reads). Without one there is
 * nothing to check a reconstruction against, and the honest answer is to refuse
 * rather than accept whatever Host header arrived -- an A2A endpoint that
 * answers for any hostname pointed at it is one CNAME away from verifying a
 * peer's signature for a host the peer never addressed.
 */

import type { IncomingMessage } from "node:http";
import { PUBLIC_GATEWAY_URL_ENV_NAMES } from "../../gateway/easy-auth-service.js";
import { reconstructForwardedRequestUrl } from "../../infra/net/forwarded-request-url.js";
import { normalizeA2aOrigin } from "../service.js";

export type A2aOriginResolution =
  | { ok: true; url: string; origin: string }
  | { ok: false; detail: string };

/** The origin this instance answers for, or null when none is configured. */
export function resolveA2aExpectedOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const name of PUBLIC_GATEWAY_URL_ENV_NAMES) {
    const value = env[name];
    if (typeof value === "string" && value.trim()) {
      const origin = normalizeA2aOrigin(value.trim());
      if (origin) {
        return origin;
      }
    }
  }
  return null;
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
        "no public URL is configured for this instance (EASY_GATEWAY_PUBLIC_URL), so a peer's signed authority cannot be checked against anything",
    };
  }
  const expectedUrl = new URL(expected);
  const url = reconstructForwardedRequestUrl(
    {
      headers: req.headers,
      url: req.url ?? "/",
      ...(req.socket?.remoteAddress ? { remoteAddress: req.socket.remoteAddress } : {}),
    },
    {
      allowedHosts: [expectedUrl.hostname],
      // Both matter for the comparison to mean anything. Without the scheme a
      // plain-HTTP instance reconstructs as https and never recognises itself;
      // without the port, neither does one on anything but 443.
      defaultScheme: expectedUrl.protocol === "http:" ? "http" : "https",
      preservePort: true,
    },
  );
  const arrived = normalizeA2aOrigin(url);
  if (!arrived || arrived !== expected) {
    return { ok: false, detail: `this instance answers for ${expected}; the request reconstructed as ${arrived ?? "an unreadable origin"}` };
  }
  return { ok: true, url, origin: expected };
}
