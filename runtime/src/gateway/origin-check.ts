import { isSidekickExtensionOrigin } from "../infra/sidekick-extension-ids.js";
import { isLoopbackHost, normalizeHostHeader } from "./net.js";

type OriginCheckResult =
  | {
      ok: true;
      matchedBy: "allowlist" | "public-origin" | "sidekick-extension" | "host-header-fallback" | "local-loopback";
    }
  | { ok: false; reason: string };

function parseOrigin(originRaw?: string): { origin: string; host: string; hostname: string } | null {
  const trimmed = (originRaw ?? "").trim();
  if (!trimmed || trimmed === "null") {
    return null;
  }
  try {
    const url = new URL(trimmed);
    // Non-special URL schemes (chrome-extension://, moz-extension://, app://, and
    // other custom schemes) have no WHATWG-registered origin, so `url.origin`
    // serializes to the string "null". That makes such a client unmatchable
    // against allowedOrigins by anything except "*". Reconstruct a stable
    // scheme://host origin for them so an operator can allowlist a specific
    // extension/app origin explicitly. This does not widen matching: the
    // reconstructed origin must still appear in allowedOrigins (or "*"), and
    // truly opaque contexts (sandboxed iframes, data: documents) send a literal
    // "null" Origin header that is already rejected above.
    let origin = url.origin.toLowerCase();
    if (origin === "null" && url.host) {
      origin = `${url.protocol}//${url.host}`.toLowerCase();
    }
    return {
      origin,
      host: url.host.toLowerCase(),
      hostname: url.hostname.toLowerCase(),
    };
  } catch {
    return null;
  }
}

export function checkBrowserOrigin(params: {
  requestHost?: string;
  origin?: string;
  allowedOrigins?: string[];
  /**
   * The instance's own public origin (`resolvePublicOrigin`). It is admitted
   * without a list entry, because an address given after start-up, as the
   * platform gives a warm gateway its owner's, is in no list the boot seeded.
   */
  publicOrigin?: string;
  allowHostHeaderOriginFallback?: boolean;
  isLocalClient?: boolean;
  /**
   * The socket's own peer is a loopback address and nothing claimed to have
   * forwarded for it. Narrower than `isLocalClient`, and true in one case where
   * that is not: `isLocalDirectRequest` fails closed when the remote address is
   * itself a configured trusted proxy and no forwarded client came with it,
   * which is every browser on a host that terminates TLS through a local
   * reverse proxy (`gateway.trustedProxies: ["127.0.0.1"]`).
   */
  isLoopbackRemote?: boolean;
}): OriginCheckResult {
  const parsedOrigin = parseOrigin(params.origin);
  if (!parsedOrigin) {
    return { ok: false, reason: "origin missing or invalid" };
  }

  const allowlist = new Set((params.allowedOrigins ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean));
  if (allowlist.has("*") || allowlist.has(parsedOrigin.origin)) {
    return { ok: true, matchedBy: "allowlist" };
  }

  if (params.publicOrigin && params.publicOrigin.toLowerCase() === parsedOrigin.origin) {
    return { ok: true, matchedBy: "public-origin" };
  }

  // The Sidekick browser extensions, built in, as they are for framing
  // (`resolveControlUiFrameAncestors` in control-ui.ts). The extension's service
  // worker opens its node connection with its own `chrome-extension://<id>`
  // Origin, which a browser sends for that extension alone, and the id is the
  // same on every install and instance, so no instance needs a config entry for
  // it. When only a config entry let it in, the Web Store build was refused by
  // every instance whose list named the unpacked build's id and not the id the
  // store issued. Compared whole: a lookalike host or another scheme is not it.
  if (isSidekickExtensionOrigin(parsedOrigin.origin)) {
    return { ok: true, matchedBy: "sidekick-extension" };
  }

  const requestHost = normalizeHostHeader(params.requestHost);
  if (params.allowHostHeaderOriginFallback === true && requestHost && parsedOrigin.host === requestHost) {
    return { ok: true, matchedBy: "host-header-fallback" };
  }

  // Dev fallback only for genuinely local socket clients, not Host-header claims.
  if (params.isLocalClient && isLoopbackHost(parsedOrigin.hostname)) {
    return { ok: true, matchedBy: "local-loopback" };
  }

  // Same-origin loopback: a browser open on the gateway host itself.
  //
  // The 0.3.206 integration-3 probe was refused CONTROL_UI_ORIGIN_NOT_ALLOWED
  // for `remote=127.0.0.1 fwd=n/a origin=http://127.0.0.1:18789
  // host=127.0.0.1:18789` (abnormality 5) -- every input the branch above wants,
  // and it still did not match, because mai lists 127.0.0.1 in
  // `gateway.trustedProxies` and `isLocalDirectRequest` then has no forwarded
  // client to trust and answers false. That fail-closed is right for auth and is
  // left alone; this branch reads the socket instead of the auth verdict.
  //
  // It does not widen acceptance beyond loopback. All three must hold: the peer
  // is loopback with nothing forwarded for it, the Origin's own host is a
  // loopback name, and it is byte-for-byte the host:port the request was
  // addressed to -- so the port must be the gateway's own. A DNS-rebinding page
  // (Origin `http://evil.example`, Host the same) fails the loopback test on the
  // Origin, and a different loopback port (`http://127.0.0.1:3000`) fails the
  // host match, which is the cross-origin case this must keep refusing.
  if (
    params.isLoopbackRemote &&
    requestHost &&
    parsedOrigin.host === requestHost &&
    isLoopbackHost(parsedOrigin.hostname)
  ) {
    return { ok: true, matchedBy: "local-loopback" };
  }

  return { ok: false, reason: "origin not allowed" };
}
