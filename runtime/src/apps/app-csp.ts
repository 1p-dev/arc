/**
 * The headers every response of an Arc app instance carries (`app-serve.ts`), whatever it is: a page, a script, a
 * picture, a refusal.
 *
 * - `sandbox allow-scripts allow-downloads`: the document's origin is opaque wherever it is shown, so it cannot read
 *   the UI origin's storage, where the operator's device key lives. Never `allow-same-origin`, and no forms, popups,
 *   modals or top navigation. The frame's own `sandbox` attribute says the same; the two are an intersection.
 * - A network policy that keeps what the app LOADS to its own files, plus display-only https images (`img-src`),
 *   audio and video media from this origin or blobs (`media-src`), and nested frames for this origin's hosted files or
 *   embedded https pages (`frame-src`, each nested frame sandboxed by the renderer per `chatEmbedSandbox`). It takes
 *   away fetch, XHR, WebSocket and EventSource (`connect-src 'none'`), so it reaches the gateway only through the SDK's
 *   port to the page that framed it, on the app's own connection (`app-credential.ts`). `frame-ancestors 'self'`: only
 *   the UI frames it. `base-uri` and `form-action` are not covered by `default-src`, so they are closed by name.
 * - NOT A WALL AGAINST SENDING DATA OUT. The frame can still open direct browser-to-browser connections (WebRTC),
 *   navigate itself to any address with data in it, use a meta refresh, or prompt the browser's DNS prefetch, and
 *   none of that is closed here. So nothing an app reads is kept in by this policy, and no later layer may rely on it
 *   to: what bounds an app is its credential's scopes and the method fence (`apps/permissions/`).
 * - `Access-Control-Allow-Origin: *`: an opaque document's module scripts reach this origin cross-origin. The files
 *   are readable by anyone holding the instance address already, and no credential rides these requests.
 * - `no-referrer`, so the instance id never reaches another site; `no-store`; `nosniff`.
 *
 * The design of 21 Nov 2026 ("Layer 1 as it will be built", item 7) fixes the base directives; display-only image,
 * media, and sandboxed nested-frame loading extend them with `img-src https:`, `media-src 'self' blob:`, and
 * `frame-src 'self' https:`.
 */

export const APP_DOCUMENT_SANDBOX = "sandbox allow-scripts allow-downloads";

export const APP_DOCUMENT_DIRECTIVES = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "frame-src 'self' https:",
  "connect-src 'none'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
] as const;

export const APP_CONTENT_SECURITY_POLICY = [APP_DOCUMENT_SANDBOX, ...APP_DOCUMENT_DIRECTIVES].join("; ");

/** The headers for one response of an app instance, whatever it carries. */
export function appResponseHeaders(): Record<string, string> {
  return {
    "Content-Security-Policy": APP_CONTENT_SECURITY_POLICY,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  };
}
