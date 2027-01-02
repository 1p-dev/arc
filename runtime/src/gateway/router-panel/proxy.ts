/**
 * Isolated-origin HTTP handler proxying CLIProxyAPI's Management UI and
 * Management API (A-1128-06 Step 4).
 *
 * Mounted ONLY on the dedicated router host (`PLAYER_ONE_ROUTER_URL`, via
 * `setRouterHostHandler`). Never registered on Arc's UI origin or content
 * origin (`PLAYER_ONE_CONTENT_URL`).
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { constants as zlibConstants, createBrotliCompress, createGzip } from "node:zlib";
import { refreshProviderDiscoveryNow } from "../../agents/providers/discovery-cache.js";
import { isSameOriginUrl } from "../../agents/providers/router-origin-guard.js";
import { getProvider, type ProviderRecord } from "../../agents/providers/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { acceptedEncodings, type StaticContentEncoding } from "../control-ui-static.js";
import { resolveRouterOrigin, ROUTER_PANEL_PATH_PREFIX } from "../router-origin.js";
import {
  injectRouterPanelBootstrap,
  isAllowedPanelSha256,
  renderSigninBounceHtml,
  sha256Hex,
} from "./bootstrap-html.js";
import { isValidRouterInstanceId, resolveEnabledRouterTarget } from "./config.js";
import { validateRouterPanelHtml } from "./html-isolation.js";
import {
  matchesSessionCsrfToken,
  redeemRouterSigninCode,
  resolveRouterSession,
  revokeRouterSessionByCookie,
  routerSessionClearCookieHeader,
  routerSessionCookieHeader,
} from "./signin.js";
import {
  isPlaceholderRouterManagementKey,
  readRouterManagementKeySecret,
  type RouterVaultFailureCode,
} from "./vault-key.js";
import { probeRouterVersion } from "./version-check.js";

const log = createSubsystemLogger("router-panel");

/** Covers Management Center v1.27.2's MAX_AUTH_FILE_SIZE (10 MiB) plus multipart framing. */
const MAX_REQUEST_BODY_BYTES = 12 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
const HTML_COMPRESS_CHUNK_BYTES = 64 * 1024;
const BROTLI_DYNAMIC_QUALITY = 4;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;
const LOGS_UPSTREAM_TIMEOUT_MS = 60_000;

/** Strict no-CDN CSP for the proxied Management Center HTML document. */
export const ROUTER_PANEL_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const SIGNIN_BOUNCE_CSP = "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "content-disposition",
  "x-cpa-version",
  "x-cpa-build-date",
  "x-cpa-support-plugin",
  "x-server-version",
  "x-server-build-date",
] as const;

const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "content-type",
  "if-none-match",
  "if-modified-since",
] as const;

const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Collapse bursts of panel writes into one forced discovery/management sync. */
export const ROUTER_PANEL_WRITE_SYNC_DEBOUNCE_MS = 1_000;

const OAUTH_STATUS_SUBPATH = "/v8/management/oauth/status";
const MAX_OAUTH_STATUS_JSON_BYTES = 64 * 1024;
const OAUTH_STATUS_SYNC_DEDUPE_TTL_MS = 2 * 60_000;
const OAUTH_STATUS_SYNC_DEDUPE_MAX = 128;

interface WriteSyncEntry {
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void> | null;
  pending: boolean;
}

const writeSyncByInstance = new Map<string, WriteSyncEntry>();
const syncedOAuthStates = new Map<string, number>();

function completedOAuthStatusState(
  method: string,
  subpath: string,
  rawQuery: string,
  status: number,
  body: Buffer,
): string | null {
  if (method !== "GET" || subpath !== OAUTH_STATUS_SUBPATH || status < 200 || status >= 300) {
    return null;
  }
  if (!rawQuery || body.length === 0 || body.length > MAX_OAUTH_STATUS_JSON_BYTES) {
    return null;
  }
  const state = new URLSearchParams(rawQuery.startsWith("?") ? rawQuery.slice(1) : rawQuery).get("state")?.trim();
  if (!state) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return (parsed as Record<string, unknown>).status === "ok" ? state : null;
    }
  } catch {
    return null;
  }
  return null;
}

function claimCompletedOAuthStateSync(instanceId: string, state: string, nowMs: number): boolean {
  for (const [key, expiresAt] of syncedOAuthStates) {
    if (expiresAt <= nowMs) {
      syncedOAuthStates.delete(key);
    }
  }
  const dedupeKey = `${instanceId.trim().toLowerCase()}\u0000${state}`;
  if (syncedOAuthStates.has(dedupeKey)) {
    return false;
  }
  if (syncedOAuthStates.size >= OAUTH_STATUS_SYNC_DEDUPE_MAX) {
    const oldest = syncedOAuthStates.keys().next().value;
    if (oldest !== undefined) {
      syncedOAuthStates.delete(oldest);
    }
  }
  syncedOAuthStates.set(dedupeKey, nowMs + OAUTH_STATUS_SYNC_DEDUPE_TTL_MS);
  return true;
}

function scheduleRouterWriteSync(
  instanceId: string,
  syncFn: (instanceId: string) => Promise<void>,
  debounceMs: number,
): void {
  const key = instanceId.trim().toLowerCase();
  let entry = writeSyncByInstance.get(key);
  if (!entry) {
    entry = { timer: null, inFlight: null, pending: false };
    writeSyncByInstance.set(key, entry);
  }
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  const runSync = (): void => {
    entry.timer = null;
    if (entry.inFlight) {
      entry.pending = true;
      return;
    }
    entry.pending = false;
    const promise = syncFn(instanceId)
      .catch((err) => {
        log.warn(
          `evt=router_panel_write_sync_failed instanceId=${instanceId} err=${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        entry.inFlight = null;
        if (entry.pending) {
          entry.pending = false;
          runSync();
        } else if (!entry.timer && writeSyncByInstance.get(key) === entry) {
          writeSyncByInstance.delete(key);
        }
      });
    entry.inFlight = promise;
  };
  entry.timer = setTimeout(runSync, Math.max(0, debounceMs));
  entry.timer.unref?.();
}

/** Test isolation only: cancel any pending debounced post-write sync timers. */
export function resetRouterPanelWriteSyncForTests(): void {
  for (const entry of writeSyncByInstance.values()) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.pending = false;
  }
  writeSyncByInstance.clear();
  syncedOAuthStates.clear();
}

export interface RouterPanelProxyDeps {
  resolveRouterOrigin?: () => string | undefined;
  getProvider?: (id: string) => ProviderRecord | undefined;
  readManagementKey?: (
    itemId: string,
  ) => Promise<{ ok: true; secret: string } | { ok: false; code?: RouterVaultFailureCode; message: string }>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  syncRouter?: (instanceId: string) => Promise<void>;
  writeSyncDebounceMs?: number;
}

/** Rejects traversal, double slashes, encoded slashes/dots, backslashes, and control chars on the RAW path. */
export function hasUnsafeRawPath(rawPath: string): boolean {
  if (!rawPath || rawPath.length > 2048) {
    return true;
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  if (rawPath.includes("\\") || rawPath.includes("//")) {
    return true;
  }
  if (/(^|\/)\.\.?(\/|$)/u.test(rawPath)) {
    return true;
  }
  if (/%2e|%2f|%5c|%00/iu.test(rawPath)) {
    return true;
  }
  return false;
}

function splitRawUrl(rawUrl: string | undefined): { rawPath: string; rawQuery: string } {
  const text = rawUrl ?? "/";
  const hashIdx = text.indexOf("#");
  const withoutHash = hashIdx >= 0 ? text.slice(0, hashIdx) : text;
  const queryIdx = withoutHash.indexOf("?");
  if (queryIdx < 0) {
    return { rawPath: withoutHash, rawQuery: "" };
  }
  return { rawPath: withoutHash.slice(0, queryIdx), rawQuery: withoutHash.slice(queryIdx) };
}

function setBaselineHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status;
  setBaselineHeaders(res);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(body);
}

function createHtmlCompressor(encoding: StaticContentEncoding, byteLength: number) {
  if (encoding === "gzip") {
    return createGzip();
  }
  return createBrotliCompress({
    params: {
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_DYNAMIC_QUALITY,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: byteLength,
    },
  });
}

function* chunkBuffer(buf: Buffer): Generator<Buffer> {
  for (let offset = 0; offset < buf.byteLength; offset += HTML_COMPRESS_CHUNK_BYTES) {
    yield buf.subarray(offset, offset + HTML_COMPRESS_CHUNK_BYTES);
  }
}

async function sendHtml(req: IncomingMessage, res: ServerResponse, status: number, csp: string, html: string) {
  if (res.destroyed || res.closed || res.writableEnded) {
    return;
  }
  const raw = Buffer.from(html, "utf8");
  const encoding = acceptedEncodings(req.headers?.["accept-encoding"])[0];
  res.statusCode = status;
  setBaselineHeaders(res);
  res.setHeader("Content-Security-Policy", csp);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Vary", "Accept-Encoding");
  if (!encoding) {
    res.setHeader("Content-Length", String(raw.byteLength));
    res.end(raw);
    return;
  }
  res.removeHeader("Content-Length");
  res.setHeader("Content-Encoding", encoding);
  try {
    await pipeline(chunkBuffer(raw), createHtmlCompressor(encoding, raw.byteLength), res);
  } catch (err) {
    const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : "";
    if (!res.destroyed && !res.closed && code !== "ERR_STREAM_PREMATURE_CLOSE") {
      log.warn(`evt=router_panel_html_compress_failed err=${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.destroyed && !res.writableEnded) {
      res.destroy();
    }
  }
}

function isAllowedUpstreamApiPath(method: string, subpath: string): boolean {
  if (subpath === "/v8/management" || subpath.startsWith("/v8/management/")) {
    return true;
  }
  // Read-only legacy probe made by Management Center's legacyBackendProbe.ts on 404.
  if (method === "GET" && subpath === "/v0/management/config") {
    return true;
  }
  return false;
}

function checkSameOriginHeaders(req: IncomingMessage, routerOrigin: string, requireOrigin: boolean): boolean {
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (requireOrigin && !originHeader) {
    return false;
  }
  if (originHeader && originHeader !== routerOrigin) {
    return false;
  }
  const fetchSite =
    typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].trim().toLowerCase() : "";
  if (fetchSite && fetchSite !== "same-origin") {
    return false;
  }
  return true;
}

async function readBoundedRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; body: Buffer } | { ok: false; tooLarge: boolean }> {
  const declared = req.headers["content-length"];
  if (typeof declared === "string" && /^\d+$/u.test(declared.trim())) {
    if (Number(declared.trim()) > maxBytes) {
      return { ok: false, tooLarge: true };
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      return { ok: false, tooLarge: true };
    }
    chunks.push(buf);
  }
  return { ok: true, body: Buffer.concat(chunks) };
}

async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; body: Buffer } | { ok: false }> {
  const declared = response.headers.get("content-length");
  if (declared && /^\d+$/u.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
    return { ok: false };
  }
  if (!response.body) {
    return { ok: true, body: Buffer.alloc(0) };
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return { ok: false };
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, body: Buffer.concat(chunks) };
}

function isAcceptableHtmlContentType(contentType: string | null): boolean {
  if (!contentType || !contentType.trim()) {
    return true;
  }
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime === "text/html" || mime === "application/xhtml+xml";
}

async function resolveVerifiedManagementKey(
  instanceId: string,
  managementKeyVaultItemId: string,
  readKey: NonNullable<RouterPanelProxyDeps["readManagementKey"]>,
): Promise<{ ok: true; managementKey: string } | { ok: false; status: number; body: string }> {
  let secretResult: { ok: true; secret: string } | { ok: false; code?: RouterVaultFailureCode; message: string };
  try {
    secretResult = await readKey(managementKeyVaultItemId);
  } catch {
    log.warn(`evt=router_panel_vault_read_failed instanceId=${instanceId} code=unavailable`);
    return { ok: false, status: 503, body: "Vault is currently unavailable." };
  }
  if (!secretResult.ok) {
    log.warn(`evt=router_panel_vault_read_failed instanceId=${instanceId} code=${secretResult.code ?? "unavailable"}`);
    const body =
      secretResult.code === "locked"
        ? "Vault is locked. Unlock the Vault and retry."
        : secretResult.code === "empty"
          ? "Router management key is empty: relink it on Accounts & Pools."
          : secretResult.code === "placeholder"
            ? "Router management key looks like an unresolved placeholder: relink it on Accounts & Pools."
            : "Router management key could not be read from Vault.";
    return { ok: false, status: 503, body };
  }
  const managementKey = typeof secretResult.secret === "string" ? secretResult.secret.trim() : "";
  if (!managementKey) {
    log.warn(`evt=router_panel_empty_management_key instanceId=${instanceId}`);
    return { ok: false, status: 503, body: "Router management key is empty: relink it on Accounts & Pools." };
  }
  if (isPlaceholderRouterManagementKey(managementKey)) {
    log.warn(`evt=router_panel_placeholder_management_key instanceId=${instanceId}`);
    return {
      ok: false,
      status: 503,
      body: "Router management key looks like an unresolved placeholder: relink it on Accounts & Pools.",
    };
  }
  return { ok: true, managementKey };
}

export function createRouterPanelHttpHandler(
  deps: RouterPanelProxyDeps = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const getOrigin = deps.resolveRouterOrigin ?? (() => resolveRouterOrigin());
  const lookupProvider = deps.getProvider ?? getProvider;
  const readKey = deps.readManagementKey ?? ((id: string) => readRouterManagementKeySecret(id));
  const fetchFn = deps.fetchImpl ?? fetch;
  const nowFn = deps.now ?? (() => Date.now());
  const syncRouterFn =
    deps.syncRouter ?? ((id: string) => refreshProviderDiscoveryNow({ providerIds: [id], force: true }));
  const writeSyncDebounceMs = deps.writeSyncDebounceMs ?? ROUTER_PANEL_WRITE_SYNC_DEBOUNCE_MS;

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const routerOrigin = getOrigin();
    if (!routerOrigin) {
      sendText(res, 404, "Not Found");
      return;
    }
    const secure = routerOrigin.startsWith("https:");
    const method = (req.method ?? "GET").toUpperCase();
    const { rawPath, rawQuery } = splitRawUrl(req.url);

    if (hasUnsafeRawPath(rawPath) || !rawPath.startsWith(ROUTER_PANEL_PATH_PREFIX)) {
      sendText(res, 400, "Bad Request");
      return;
    }

    const rest = rawPath.slice(ROUTER_PANEL_PATH_PREFIX.length);
    const slashIdx = rest.indexOf("/");
    const instanceId = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    const subpath = slashIdx >= 0 ? rest.slice(slashIdx) : "";

    if (!isValidRouterInstanceId(instanceId)) {
      sendText(res, 404, "Not Found");
      return;
    }

    // 1. One-time-code sign-in exchange: GET /__router__/<instanceId>/signin?code=...
    if (subpath === "/signin") {
      if (method !== "GET") {
        sendText(res, 405, "Method Not Allowed");
        return;
      }
      const target = resolveEnabledRouterTarget(instanceId, lookupProvider);
      if (!target) {
        sendText(res, 404, "Router panel not available");
        return;
      }
      const params = new URLSearchParams(rawQuery.startsWith("?") ? rawQuery.slice(1) : rawQuery);
      const code = params.get("code") ?? "";
      const redeemed = redeemRouterSigninCode(
        code,
        {
          instanceId,
          managementKeyVaultItemId: target.managementKeyVaultItemId,
          upstreamRoot: target.upstreamRoot,
        },
        nowFn(),
      );
      if (!redeemed) {
        log.warn(`evt=router_panel_signin_denied instanceId=${instanceId}`);
        sendText(res, 403, "Sign-in code is invalid or expired. Reopen the router panel from Arc Admin.");
        return;
      }
      res.setHeader("Set-Cookie", routerSessionCookieHeader(instanceId, redeemed.sessionToken, secure));
      log.info(`evt=router_panel_signin_ok instanceId=${instanceId}`);
      await sendHtml(req, res, 200, SIGNIN_BOUNCE_CSP, renderSigninBounceHtml(instanceId));
      return;
    }

    // 2. Explicit sign-out: POST /__router__/<instanceId>/signout
    if (subpath === "/signout") {
      if (method !== "POST") {
        sendText(res, 405, "Method Not Allowed");
        return;
      }
      if (!checkSameOriginHeaders(req, routerOrigin, true)) {
        sendText(res, 403, "Forbidden");
        return;
      }
      revokeRouterSessionByCookie(req.headers.cookie, secure);
      res.statusCode = 204;
      setBaselineHeaders(res);
      res.setHeader("Set-Cookie", routerSessionClearCookieHeader(instanceId, secure));
      res.end();
      return;
    }

    const target = resolveEnabledRouterTarget(instanceId, lookupProvider);
    if (!target) {
      sendText(res, 404, "Router panel not available");
      return;
    }

    const session = resolveRouterSession(
      req.headers.cookie,
      {
        instanceId,
        managementKeyVaultItemId: target.managementKeyVaultItemId,
        upstreamRoot: target.upstreamRoot,
      },
      secure,
      nowFn(),
    );
    if (!session) {
      sendText(res, 401, "Session expired or missing. Reopen this router panel from Arc Admin -> Accounts & Pools.");
      return;
    }

    // Redirect bare /__router__/<id> -> /__router__/<id>/ once authenticated.
    if (subpath === "") {
      if (method !== "GET" && method !== "HEAD") {
        sendText(res, 405, "Method Not Allowed");
        return;
      }
      const fetchSite =
        typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].trim().toLowerCase() : "";
      if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
        sendText(res, 403, "Forbidden");
        return;
      }
      res.statusCode = 303;
      setBaselineHeaders(res);
      res.setHeader("Location", `${ROUTER_PANEL_PATH_PREFIX}${instanceId}/`);
      res.end();
      return;
    }

    // 3. Proxied Management Center HTML document: GET /__router__/<instanceId>/
    if (subpath === "/" || subpath === "/management.html") {
      if (method !== "GET") {
        sendText(res, 405, "Method Not Allowed");
        return;
      }
      const fetchSite =
        typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].trim().toLowerCase() : "";
      if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
        sendText(res, 403, "Forbidden");
        return;
      }
      const upstreamUrl = `${target.upstreamRoot}/management.html`;
      if (!isSameOriginUrl(target.upstreamRoot, upstreamUrl)) {
        sendText(res, 502, "Invalid upstream router URL");
        return;
      }
      // Without an explicit operator SHA-256 pin, verify CLIProxyAPI version compatibility (>=8.0.0 <9.0.0)
      // through `guardRouterManagementFetch` (zero retries on 401/403) before serving management.html.
      if (!target.pinnedSha256) {
        const keyResult = await resolveVerifiedManagementKey(instanceId, target.managementKeyVaultItemId, readKey);
        if (!keyResult.ok) {
          sendText(res, keyResult.status, keyResult.body);
          return;
        }
        const versionCheck = await probeRouterVersion({
          instanceId,
          upstreamRoot: target.upstreamRoot,
          managementKey: keyResult.managementKey,
          fetchFn,
          now: nowFn,
        });
        if (!versionCheck.ok) {
          const versionSuffix = versionCheck.observedVersion ? ` version=${versionCheck.observedVersion}` : "";
          log.warn(
            `evt=router_panel_version_incompatible instanceId=${instanceId} code=${versionCheck.code}${versionSuffix}`,
          );
          sendText(res, 502, versionCheck.message);
          return;
        }
      }
      let upstream: Response;
      try {
        upstream = await fetchFn(upstreamUrl, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(DEFAULT_UPSTREAM_TIMEOUT_MS),
          headers: { Accept: "text/html" },
        });
      } catch (err) {
        log.warn(
          `evt=router_panel_upstream_error instanceId=${instanceId} err=${err instanceof Error ? err.message : String(err)}`,
        );
        sendText(res, 502, "Could not reach the router's management panel.");
        return;
      }
      if (upstream.status !== 200) {
        sendText(res, 502, `Upstream router returned HTTP ${upstream.status} for management.html.`);
        return;
      }
      if (!isAcceptableHtmlContentType(upstream.headers.get("content-type"))) {
        log.warn(`evt=router_panel_html_rejected instanceId=${instanceId} code=unexpected_content_type`);
        sendText(res, 502, "Upstream router returned a non-HTML content type for management.html.");
        return;
      }
      const htmlBuf = await readBoundedResponseBody(upstream, MAX_RESPONSE_BODY_BYTES);
      if (!htmlBuf.ok) {
        sendText(res, 502, "Upstream management.html exceeded the 16 MiB size limit.");
        return;
      }
      if (target.pinnedSha256) {
        const digest = sha256Hex(htmlBuf.body);
        if (!isAllowedPanelSha256(digest, target.pinnedSha256)) {
          log.warn(`evt=router_panel_hash_mismatch instanceId=${instanceId} observedSha256=${digest}`);
          sendText(
            res,
            502,
            `Management panel integrity check failed (unexpected SHA-256: ${digest}). Update or clear your pinned digest before opening.`,
          );
          return;
        }
      }
      const htmlText = htmlBuf.body.toString("utf8");
      const htmlCheck = validateRouterPanelHtml(htmlText);
      if (!htmlCheck.ok) {
        log.warn(`evt=router_panel_html_rejected instanceId=${instanceId} code=${htmlCheck.code}`);
        sendText(res, 502, htmlCheck.detail);
        return;
      }
      const injected = injectRouterPanelBootstrap(htmlText, {
        instanceId,
        csrfToken: session.csrfToken, // secret-scan-ok -- per-session random CSRF token
      });
      await sendHtml(req, res, 200, ROUTER_PANEL_CSP, injected);
      return;
    }

    // 4. Proxied Management API calls: /v8/management/* and GET /v0/management/config
    if (!isAllowedUpstreamApiPath(method, subpath)) {
      sendText(res, 404, "Not Found");
      return;
    }

    if (!matchesSessionCsrfToken(session.csrfToken, req.headers.authorization)) {
      sendText(res, 401, "Missing or invalid router panel session token");
      return;
    }

    const requireOrigin = method !== "GET" && method !== "HEAD";
    if (!checkSameOriginHeaders(req, routerOrigin, requireOrigin)) {
      sendText(res, 403, "Cross-origin router management requests are forbidden");
      return;
    }

    const keyResult = await resolveVerifiedManagementKey(instanceId, target.managementKeyVaultItemId, readKey);
    if (!keyResult.ok) {
      sendText(res, keyResult.status, keyResult.body);
      return;
    }
    const { managementKey } = keyResult;

    let requestBody: Buffer | undefined;
    if (BODY_METHODS.has(method)) {
      const readRes = await readBoundedRequestBody(req, MAX_REQUEST_BODY_BYTES);
      if (!readRes.ok) {
        sendText(res, 413, "Request body exceeds 12 MiB limit");
        return;
      }
      if (readRes.body.length > 0) {
        requestBody = readRes.body;
      }
    }

    const upstreamUrl = `${target.upstreamRoot}${subpath}${rawQuery}`;
    if (!isSameOriginUrl(target.upstreamRoot, upstreamUrl)) {
      sendText(res, 400, "Upstream path escaped router origin");
      return;
    }

    const upstreamHeaders = new Headers();
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const val = req.headers[name];
      if (typeof val === "string" && val.trim()) {
        upstreamHeaders.set(name, val);
      }
    }
    upstreamHeaders.set("Authorization", `Bearer ${managementKey}`);

    const timeoutMs = subpath.includes("/logs") ? LOGS_UPSTREAM_TIMEOUT_MS : DEFAULT_UPSTREAM_TIMEOUT_MS;
    let upstream: Response;
    try {
      upstream = await fetchFn(upstreamUrl, {
        method,
        headers: upstreamHeaders,
        body: requestBody ? new Uint8Array(requestBody) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      log.warn(
        `evt=router_panel_api_upstream_error instanceId=${instanceId} err=${err instanceof Error ? err.message : String(err)}`,
      );
      sendText(res, 502, "Could not reach the upstream router management API.");
      return;
    }

    // Refuse upstream redirects so the router cannot bounce the browser off-origin.
    if (upstream.status >= 300 && upstream.status < 400) {
      sendText(res, 502, "Upstream router returned an unexpected redirect.");
      return;
    }

    const resBuf = await readBoundedResponseBody(upstream, MAX_RESPONSE_BODY_BYTES);
    if (!resBuf.ok) {
      sendText(res, 502, "Upstream router response exceeded the 16 MiB size limit.");
      return;
    }

    res.statusCode = upstream.status;
    setBaselineHeaders(res);
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const val = upstream.headers.get(name);
      if (val) {
        res.setHeader(name, val);
      }
    }
    res.end(resBuf.body);

    // Debounced forced sync after any successful management write (POST/PUT/PATCH/DELETE to /v8/management/*),
    // or after a polled OAuth session completes (`GET /v8/management/oauth/status?state=...` returning
    // `{"status":"ok"}`, which fires after CLIProxyAPI writes the auth file even when the OAuth callback landed on
    // CLIProxyAPI's own port or a device flow completed with zero non-GET management calls).
    const isManagementWrite =
      method !== "GET" &&
      method !== "HEAD" &&
      method !== "OPTIONS" &&
      (subpath === "/v8/management" || subpath.startsWith("/v8/management/"));
    if (isManagementWrite && upstream.status >= 200 && upstream.status < 300) {
      scheduleRouterWriteSync(instanceId, syncRouterFn, writeSyncDebounceMs);
    } else {
      const completedState = completedOAuthStatusState(method, subpath, rawQuery, upstream.status, resBuf.body);
      if (completedState && claimCompletedOAuthStateSync(instanceId, completedState, nowFn())) {
        scheduleRouterWriteSync(instanceId, syncRouterFn, writeSyncDebounceMs);
      }
    }
  };
}
