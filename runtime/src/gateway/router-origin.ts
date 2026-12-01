/**
 * Dedicated isolated origin for the gateway-proxied router management UI
 * (A-1128-06 Step 4).
 *
 * Management Center's JavaScript must NEVER run on Arc's UI origin (whose
 * localStorage holds the operator's device signing key and device token) and
 * must NEVER share `PLAYER_ONE_CONTENT_URL` (which serves untrusted
 * agent-written pages under `/__files__/`). `PLAYER_ONE_ROUTER_URL` names a
 * third, dedicated origin:
 *
 * - **On the router host** a request may reach `/__router__/<instanceId>/...`
 *   and nothing else: no UI, no API, no `/__files__/`, no WebSocket upgrades.
 * - **On any other host** (UI host, content host) `/__router__/` is never
 *   served.
 * - **When `PLAYER_ONE_ROUTER_URL` is unset or invalid,** router panel sign-in
 *   fails closed (`router_origin_not_configured`). There is no CSP sandbox
 *   fallback because Management Center reads `localStorage` unconditionally at
 *   boot and requires `SameSite=Strict` cookies.
 */

import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { resolveContentOrigin } from "./content-origin.js";
import { isLoopbackHost } from "./net.js";
import { parsePublicUrl, resolvePublicOrigin } from "./public-url.js";

/** Environment variable naming the dedicated router panel origin. */
export const ROUTER_URL_ENV_NAME = "PLAYER_ONE_ROUTER_URL";

/** The single path prefix answered on the router host. */
export const ROUTER_PANEL_PATH_PREFIX = "/__router__/";

const log = createSubsystemLogger("router-origin");
let warnedFor: string | undefined;

function warnOnce(value: string, reason: string): void {
  if (warnedFor === value) {
    return;
  }
  warnedFor = value;
  log.warn(`evt=router_origin_ignored ${ROUTER_URL_ENV_NAME} is not used: ${reason}; router management panel disabled`);
}

function defaultPort(protocol: string): string {
  return protocol === "https:" ? "443" : "80";
}

function withoutTrailingDot(hostname: string): string {
  return hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
}

function sameAuthority(a: URL, b: URL, protocol: string): boolean {
  return (
    withoutTrailingDot(a.hostname) === withoutTrailingDot(b.hostname) &&
    (a.port || defaultPort(protocol)) === (b.port || defaultPort(protocol))
  );
}

/**
 * Resolves the dedicated router management UI origin, or `undefined` when
 * unset or unusable: not an http(s) origin, a loopback host, missing
 * `PLAYER_ONE_PUBLIC_URL`, or matching either the UI origin or the content
 * origin (`PLAYER_ONE_CONTENT_URL`).
 */
export function resolveRouterOrigin(
  env: NodeJS.ProcessEnv = process.env,
  readPublicOrigin: () => string | undefined = () => resolvePublicOrigin(env),
  readContentOrigin: () => string | undefined = () => resolveContentOrigin(env, readPublicOrigin),
): string | undefined {
  const raw = env[ROUTER_URL_ENV_NAME]?.trim();
  if (!raw) {
    return undefined;
  }
  const parsed = parsePublicUrl(raw);
  if (!parsed.ok) {
    warnOnce(raw, parsed.reason.replace("the public URL", "it"));
    return undefined;
  }
  const routerUrl = new URL(parsed.url);
  if (isLoopbackHost(withoutTrailingDot(routerUrl.hostname))) {
    warnOnce(raw, "it is a loopback address, which the operator's socket would admit");
    return undefined;
  }
  const publicOrigin = readPublicOrigin();
  if (!publicOrigin) {
    warnOnce(raw, "the instance has no public address (PLAYER_ONE_PUBLIC_URL) to tell the UI's host from it");
    return undefined;
  }
  if (sameAuthority(new URL(publicOrigin), routerUrl, routerUrl.protocol)) {
    warnOnce(raw, "it is the instance's own public address, where the UI is");
    return undefined;
  }
  const contentOrigin = readContentOrigin();
  if (contentOrigin && sameAuthority(new URL(contentOrigin), routerUrl, routerUrl.protocol)) {
    warnOnce(raw, "it is the content origin (PLAYER_ONE_CONTENT_URL), where untrusted agent pages run");
    return undefined;
  }
  return parsed.url;
}

/** Whether a request arrived on the dedicated router host, by its `Host` header. */
export function isRouterHostRequest(
  req: { headers?: IncomingHttpHeaders },
  origin: string | undefined = resolveRouterOrigin(),
): boolean {
  if (!origin) {
    return false;
  }
  const host = req.headers?.host;
  if (typeof host !== "string" || !host) {
    return false;
  }
  const routerUrl = new URL(origin);
  let asked: URL;
  try {
    asked = new URL(`${routerUrl.protocol}//${host}`);
  } catch {
    return false;
  }
  if (asked.username || asked.password || asked.pathname !== "/" || asked.search || asked.hash) {
    return false;
  }
  return sameAuthority(asked, routerUrl, routerUrl.protocol);
}

type RouterHostHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

const ROUTER_HOST_HANDLER = Symbol.for("player-one.gateway.routerHostHandler");

function handlerSlot(): { handler?: RouterHostHandler } {
  return resolveGlobalSingleton(ROUTER_HOST_HANDLER, () => ({}));
}

/** Installs the HTTP handler for `/__router__/` on the dedicated router host. */
export function setRouterHostHandler(handler: RouterHostHandler | undefined): void {
  handlerSlot().handler = handler;
}

/**
 * Answers a request that arrived on the router host: `/__router__/` goes to
 * the installed router panel handler, and everything else is 404.
 */
export async function answerRouterHostRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const rawUrl = req.url ?? "/";
  // Do not normalize `..` or `//` before the router panel handler inspects the raw URL.
  const queryStart = rawUrl.indexOf("?");
  const rawPath = queryStart >= 0 ? rawUrl.slice(0, queryStart) : rawUrl;
  const handler = handlerSlot().handler;
  if (handler && (rawPath === "/__router__" || rawPath.startsWith(ROUTER_PANEL_PATH_PREFIX))) {
    await handler(req, res);
    return;
  }
  res.statusCode = 404;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end("Not Found");
}

/** Clears the once-only warning between tests. */
export function resetRouterOriginWarningForTests(): void {
  warnedFor = undefined;
}
