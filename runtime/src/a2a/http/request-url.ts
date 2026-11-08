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
 * uses for "where can this instance be reached" (`PLAYER_ONE_GATEWAY_PUBLIC_URL` and
 * its siblings, the same list the auth service reads). Without one there is
 * nothing to check a reconstruction against, and the honest answer is to refuse
 * rather than accept whatever Host header arrived -- an A2A endpoint that
 * answers for any hostname pointed at it is one CNAME away from verifying a
 * peer's signature for a host the peer never addressed.
 */

import type { IncomingMessage } from "node:http";
import { PUBLIC_GATEWAY_URL_ENV_NAMES } from "../../gateway/player-one-auth-service.js";
import { readConfiguredPublicUrl } from "../../gateway/public-url.js";
import { reconstructForwardedRequestUrl } from "../../infra/net/forwarded-request-url.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
// FROM ITS OWNER, NOT THROUGH `service.ts`'s RE-EXPORT. `service.ts:187`
// re-exports this function from `origin.ts`, and importing it through there
// dragged the WHOLE of `service.ts` -- `authorizeA2aRequest` included -- into
// the module graph of every route that reconstructs a URL. Section 08's open
// route must provably reach neither, and its module-graph test found this
// rather than a reader doing. One owner, imported directly; no behaviour
// changes, and the paired route's graph gets smaller too.
import { normalizeA2aOrigin } from "../origin.js";

const log = createSubsystemLogger("a2a-pairing");

export type A2aOriginResolution = { ok: true; url: string; origin: string } | { ok: false; detail: string };

/**
 * Where peers reach this instance, and NOT where it binds.
 *
 * The auth service's list is shared, minus the LISTEN-URL entry: the
 * listen URL is where the process binds, which on anything behind an ingress is
 * not an address a peer can use, and on a default install is
 * `http://0.0.0.0:18789`. That normalises cleanly, so it was accepted, and
 * every peer request was then refused `wrong_origin` against an origin nobody
 * can address -- with a log line naming a plausible-looking URL, so the
 * operator had nothing to act on. Measured by the independent review of chunks
 * B and C.
 *
 * A wildcard bind address is refused for the same reason even when it arrives
 * through a public-URL name. Loopback is NOT refused: two instances on one box
 * is a legitimate pairing, and the end-to-end tests are exactly that.
 */
const A2A_PUBLIC_ORIGIN_ENV_NAMES = PUBLIC_GATEWAY_URL_ENV_NAMES.filter(
  (name: string) => name !== "PLAYER_ONE_GATEWAY_LISTEN_URL",
);

/** Addresses a process binds to and no peer can dial. */
const UNROUTABLE_BIND_HOSTS = new Set(["0.0.0.0", "::", "0000:0000:0000:0000:0000:0000:0000:0000"]);

export function resolveA2aExpectedOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const name of A2A_PUBLIC_ORIGIN_ENV_NAMES) {
    const value = env[name];
    if (typeof value !== "string" || !value.trim()) {
      continue;
    }
    const origin = normalizeA2aOrigin(value.trim());
    if (!origin) {
      continue;
    }
    let hostname: string;
    try {
      hostname = new URL(origin).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (UNROUTABLE_BIND_HOSTS.has(hostname)) {
      log.warn(`a2a: ${name} is ${origin}, which is a bind address and not one a peer can reach; ignoring it`);
      continue;
    }
    return origin;
  }
  // Checked by its own parser (an origin, never a bind address), so it needs
  // no bind-address test here.
  return normalizeA2aOrigin(readConfiguredPublicUrl() ?? "") ?? null;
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
        "no public URL is configured for this instance (PLAYER_ONE_GATEWAY_PUBLIC_URL), so a peer's signed authority cannot be checked against anything",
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
      // The scheme comes from the configured origin, never from an
      // unauthenticated caller's header: a peer chooses what it signs, and a
      // scheme it can also choose at the verifier binds nothing.
      trustForwardedProto: false,
    },
  );
  const arrived = normalizeA2aOrigin(url);
  if (!arrived || arrived !== expected) {
    return {
      ok: false,
      detail: `this instance answers for ${expected}; the request reconstructed as ${arrived ?? "an unreadable origin"}`,
    };
  }
  return { ok: true, url, origin: expected };
}
