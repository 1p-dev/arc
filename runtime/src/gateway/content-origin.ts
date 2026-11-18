/**
 * Agent-made pages get an origin of their own (1p-dev/arc#61).
 *
 * The operator UI keeps the device's signing identity, private key included,
 * in its origin's local storage. A hosting mount or an inline `serve_file`
 * page is JavaScript the agent wrote, so served on the UI's origin it could
 * read that key and act as the operator. `PLAYER_ONE_CONTENT_URL` names a
 * second address for this instance (a hostname on the user-content domain),
 * and every agent-made page is served there:
 *
 * - **On the content host** a request may reach `/__files__/` and nothing
 *   else: no UI, no API, no WebSocket. The host is the isolation, so pages
 *   are served as written, storage and cookies included.
 * - **On any other host,** with a content address set, a page is sent there
 *   with a 307, so old `/__files__/` links keep working.
 * - **With no content address,** a page is served on the UI's host under a
 *   `sandbox` policy: the browser gives it an opaque origin, in the pane's
 *   frame and in a tab of its own alike, so it cannot reach the UI's storage.
 *   The price is the page's own storage and cookies, which an opaque origin
 *   does not have; setting the content address gives them back.
 *
 * The address comes from the environment only, like the platform's other
 * per-instance addresses in the tenant secret, and is checked when read: a
 * value that is not a usable origin, or one on the UI's own host, reads as no
 * content address, so a typo leaves pages sandboxed rather than unreachable.
 */

import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isLoopbackHost } from "./net.js";
import { parsePublicUrl, resolvePublicOrigin } from "./public-url.js";

/** Where the content address is set. This module owns the name. */
export const CONTENT_URL_ENV_NAME = "PLAYER_ONE_CONTENT_URL";

/** The one path prefix the content host answers. */
export const HOSTED_CONTENT_PATH_PREFIX = "/__files__/";

/**
 * The policy an agent-made document is served under when the install has no
 * content address. No `allow-same-origin`, so the document's origin is opaque
 * wherever it is shown. Scripts, forms, pop-ups (which leave the sandbox, so a
 * link out opens an ordinary page), dialogs, downloads and pointer lock (games)
 * stay. No `allow-top-navigation`: in the pane's frame the page may not take
 * the operator's window elsewhere.
 */
export const HOSTED_DOCUMENT_SANDBOX_CSP =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock";

/**
 * How an agent-made page is delivered for one request: as written on its own
 * host, sent to that host, or sandboxed on this one.
 */
export type HostedDelivery = { kind: "own-origin" } | { kind: "redirect"; origin: string } | { kind: "sandboxed" };

const log = createSubsystemLogger("content-origin");
let warnedFor: string | undefined;

function warnOnce(value: string, reason: string): void {
  if (warnedFor === value) {
    return;
  }
  warnedFor = value;
  log.warn(`evt=content_origin_ignored ${CONTENT_URL_ENV_NAME} is not used: ${reason}; agent-made pages are sandboxed`);
}

function defaultPort(protocol: string): string {
  return protocol === "https:" ? "443" : "80";
}

function withoutTrailingDot(hostname: string): string {
  return hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
}

/** Whether two parsed addresses name the same host and port, a trailing dot and a spelled-out default port aside. */
function sameAuthority(a: URL, b: URL, protocol: string): boolean {
  return (
    withoutTrailingDot(a.hostname) === withoutTrailingDot(b.hostname) &&
    (a.port || defaultPort(protocol)) === (b.port || defaultPort(protocol))
  );
}

/**
 * The content address as an origin, or undefined when none is set or the one
 * set is not usable: not an http(s) origin, the UI's own host, or set on an
 * instance that does not know its own public address. Without that address
 * the two hosts cannot be told apart, and a content address that turned out
 * to be the UI's host would serve pages unsandboxed on the origin whose
 * storage holds the operator's key.
 */
export function resolveContentOrigin(
  env: NodeJS.ProcessEnv = process.env,
  readPublicOrigin: () => string | undefined = () => resolvePublicOrigin(env),
): string | undefined {
  const raw = env[CONTENT_URL_ENV_NAME]?.trim();
  if (!raw) {
    return undefined;
  }
  const parsed = parsePublicUrl(raw);
  if (!parsed.ok) {
    warnOnce(raw, parsed.reason.replace("the public URL", "it"));
    return undefined;
  }
  const content = new URL(parsed.url);
  // A loopback page origin is one the operator socket's origin check admits
  // from a local client (origin-check.ts), so a content host is never one.
  if (isLoopbackHost(withoutTrailingDot(content.hostname))) {
    warnOnce(raw, "it is a loopback address, which the operator's socket would admit");
    return undefined;
  }
  const publicOrigin = readPublicOrigin();
  if (!publicOrigin) {
    warnOnce(raw, "the instance has no public address (PLAYER_ONE_PUBLIC_URL) to tell the UI's host from it");
    return undefined;
  }
  if (sameAuthority(new URL(publicOrigin), content, content.protocol)) {
    warnOnce(raw, "it is the instance's own public address, where the UI is");
    return undefined;
  }
  return parsed.url;
}

/** Whether a request arrived on the content host, by its `Host` header. */
export function isContentHostRequest(
  req: { headers?: IncomingHttpHeaders },
  origin: string | undefined = resolveContentOrigin(),
): boolean {
  if (!origin) {
    return false;
  }
  const host = req.headers?.host;
  if (typeof host !== "string" || !host) {
    return false;
  }
  const content = new URL(origin);
  let asked: URL;
  try {
    asked = new URL(`${content.protocol}//${host}`);
  } catch {
    return false;
  }
  if (asked.username || asked.password || asked.pathname !== "/" || asked.search || asked.hash) {
    return false;
  }
  return sameAuthority(asked, content, content.protocol);
}

/** How this request's agent-made page is delivered. */
export function hostedDeliveryFor(
  req: { headers?: IncomingHttpHeaders },
  origin: string | undefined = resolveContentOrigin(),
): HostedDelivery {
  if (!origin) {
    return { kind: "sandboxed" };
  }
  return isContentHostRequest(req, origin) ? { kind: "own-origin" } : { kind: "redirect", origin };
}

/**
 * The same page on the content host: the origin, then the request's own path
 * and query as the URL parser settles them. Only the path is taken from the
 * request, never a host, so an absolute-form or `//host` request line cannot
 * point the redirect anywhere else.
 */
export function contentOriginLocation(origin: string, requestUrl: string | undefined): string {
  const url = new URL(requestUrl ?? "/", "http://localhost");
  return `${origin}${url.pathname}${url.search}`;
}

/** One media type with optional parameters, and nothing else: a comma would be a second type. HTTP whitespace only. */
const SINGLE_MEDIA_TYPE = /^[ \t]*([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)[ \t]*(?:;[^,]*)?$/i;

const INERT_TYPE_PREFIXES = ["image/", "audio/", "video/", "font/"];

/** Types a browser never runs script in when it opens them (with `nosniff`, which every response carries). */
const INERT_TYPES = new Set([
  "application/pdf",
  "application/json",
  "application/octet-stream",
  "application/zip",
  "application/gzip",
  "application/wasm",
  "text/plain",
  "text/csv",
  "text/markdown",
  "text/css",
  "text/javascript",
  "application/javascript",
]);

/**
 * Whether a response of this type may be opened as a page that runs script.
 * Decided by what is known to be inert, never by what is known to be a page:
 * a `serve_file` type is the agent's own string, and a browser reads
 * `text/plain, text/html` as HTML. So only one well-formed type from the inert
 * list (pictures other than SVG, sound, video, fonts, PDF, text, JSON, scripts,
 * styles, downloads) is inert; HTML, every XML type, anything unknown and
 * anything malformed may run as a page.
 */
export function mayRunAsPage(contentType: string): boolean {
  const match = SINGLE_MEDIA_TYPE.exec(contentType);
  const essence = match?.[1]?.toLowerCase();
  if (!essence || essence.includes("xml")) {
    return true;
  }
  return !(INERT_TYPES.has(essence) || INERT_TYPE_PREFIXES.some((prefix) => essence.startsWith(prefix)));
}

/** The sandbox header for an agent-made document under this delivery, when it needs one. */
export function hostedDocumentPolicy(delivery: HostedDelivery, contentType: string): Record<string, string> {
  return delivery.kind === "sandboxed" && mayRunAsPage(contentType)
    ? { "Content-Security-Policy": HOSTED_DOCUMENT_SANDBOX_CSP }
    : {};
}

type ContentHostHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

const CONTENT_HOST_HANDLER = Symbol.for("player-one.gateway.contentHostHandler");

function handlerSlot(): { handler?: ContentHostHandler } {
  return resolveGlobalSingleton(CONTENT_HOST_HANDLER, () => ({}));
}

/** Names the handler for `/__files__/` on the content host (the HTTP routes install it, beside the route itself). */
export function setContentHostHandler(handler: ContentHostHandler | undefined): void {
  handlerSlot().handler = handler;
}

/**
 * Answers a request that arrived on the content host: `/__files__/` goes to
 * the handler the HTTP routes named, and everything else is 404, so the
 * content host never serves the UI, the API or anything another route owns.
 */
export async function answerContentHostRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  const handler = handlerSlot().handler;
  if (handler && pathname.startsWith(HOSTED_CONTENT_PATH_PREFIX)) {
    await handler(req, res);
    return;
  }
  res.statusCode = 404;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end("Not Found");
}

/** Clears the once-only warning between tests. */
export function resetContentOriginWarningForTests(): void {
  warnedFor = undefined;
}
