/**
 * Seam: the URL a request was addressed to, reconstructed safely.
 *
 * `runtime/extensions/voice-call` hardened this against host-header injection
 * for the telephony webhooks, and the A2A pairing route and section 02's A2A
 * ingress need exactly it: both sign and verify `@authority` and `@scheme`, so
 * both have to agree with the peer about what host the request reached. Core
 * cannot import an extension, so the module moved into core and voice-call
 * reaches it back through here. One host-injection guard in the runtime, not
 * two.
 */
export {
  getHeader,
  reconstructForwardedRequestUrl,
  type ForwardedRequestContext,
  type ForwardedUrlOptions,
  type HttpHeaderMap,
} from "../infra/net/forwarded-request-url.js";
