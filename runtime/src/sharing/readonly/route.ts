/**
 * The read-only copy's public page: `GET /__a2a__/read/<token>` draws the
 * snapshot, `GET /__a2a__/read/<token>/f/<id>` serves one of its files,
 * `/p/<id>` previews it and `/v/<id>` serves a PDF to the browser's own
 * viewer. A file's id is the same at every snapshot of the copy
 * (`file-id.ts`), so a saved link never opens a different file.
 *
 * THIS ROUTE SERVES ONE SNAPSHOT AND NOTHING ELSE. It resolves a copy only by
 * its token's digest in the copies' own table, reads only that copy's folder,
 * and never the chat, a workspace, a session or any other route's data. It
 * needs no sign-in and honors none: no cookie and no Authorization header is
 * read for a copy open to anyone, so a signed-in operator opening its link
 * sees what a stranger sees. A copy for people signed in to this instance has
 * its own gate (`signedInGate`, `signin.ts`), the one place a cookie is read.
 *
 * ONE ANSWER FOR EVERY MISS: a token that never existed, a rotated one, an
 * ended or expired copy and a file that is not there are the same 404, so the
 * route is no oracle for which copies exist. A miss also costs the caller's
 * address on the A2A stranger limiter (ten a minute, as the share link's
 * route), and every read costs it on the route's own, wider limiter.
 *
 * THE TOKEN IS A CREDENTIAL: it never enters a log line or an answer body.
 *
 * Every answer carries `noindex`, `no-referrer` and `no-store`; the page's
 * Content-Security-Policy allows its one stylesheet by hash, images from this
 * origin, its one fixed script by hash, asks of this origin alone, and frames
 * this origin alone (a PDF's viewer, below; no form). The script opens the copy's files in a panel from their
 * previews here, and on a Live page asks this same address, nothing else, for
 * a newer update: the page carries the version it was drawn at, and a request
 * naming it (`If-None-Match`) while it is still current is a 304 with no body.
 * Such a request is the page following, not a reader opening it, so it is not
 * counted as a view. A file the operator does not share (`excluded`, read at
 * each request) is the one 404, and the page names it without a link. A file is
 * sandboxed, and only plain image types are served inline, every other type
 * as an `application/octet-stream` download, so an uploaded SVG or HTML file
 * can never run on this origin.
 *
 * THE ONE UNSANDBOXED FILE IS A VERIFIED PDF, on `/v/` alone (Frank,
 * 2026-11-16: the sharer is trusted; `pdf.ts`). The browser's PDF viewer will
 * not run in a sandboxed response, so `/v/` serves it inline under a CSP that
 * allows nothing but being framed by this origin, and is the one 404 for any
 * file that is not a verified PDF. Its bytes are the stored file `/f/`
 * downloads, masked as the take masked them: the viewer shows nothing the
 * download does not.
 */

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveA2aClientAddress } from "../../a2a/http/client-address.js";
import {
  A2A_PEER_RATE_LIMIT_SCOPES,
  chargeA2aPeerRateLimit,
  checkA2aPeerRateLimit,
} from "../../a2a/http/peer-rate-limit.js";
import { resolveA2aExpectedOrigin } from "../../a2a/http/request-url.js";
import { createAuthRateLimiter, type AuthRateLimiter } from "../../gateway/auth-rate-limit.js";
import { buildContentDisposition } from "../../gateway/player-one-http/content-disposition.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { shareLinkDigest } from "../link.js";
import { findReadonlyFile } from "./file-id.js";
import { parseReadonlyPath, readonlySigninCode, type ReadonlyRequest } from "./link.js";
import { READONLY_PAGE_SCRIPT_HASH } from "./page-script.js";
import { READONLY_PAGE_STYLE_HASH } from "./page-style.js";
import { isViewablePdf, READONLY_PDF_TYPE } from "./pdf.js";
import { renderReadonlyPage, renderReadonlyPreview } from "./render.js";
import { hasReadonlySession, readonlySessionCookie, redeemReadonlySigninCode } from "./signin.js";
import { readReadonlyFile, readReadonlySnapshot } from "./snapshot-store.js";
import { countReadonlyView, findReadonlyCopyByDigest, type ReadonlyCopyRecord } from "./store.js";
import {
  READONLY_INLINE_IMAGE_TYPES,
  READONLY_READS_PER_MINUTE,
  READONLY_ROUTE_PREFIX,
  type ReadonlySnapshot,
} from "./types.js";

const log = createSubsystemLogger("sharing");
const READ_SCOPE = "a2a-share-read";

const COMMON_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const PAGE_CSP = [
  "default-src 'none'",
  "img-src 'self'",
  `style-src ${READONLY_PAGE_STYLE_HASH}`,
  `script-src ${READONLY_PAGE_SCRIPT_HASH}`,
  "connect-src 'self'",
  // A PDF preview frames its `/v/` address, under its own CSP below. 'self' and not the narrower
  // `<origin>/__a2a__/read/`: CSP takes a path only on a host source, never on 'self', and this route
  // is reached at more than one address (the public URL, a tunnel, localhost) with only the
  // reader-sent Host header to name the one in use. Nothing in the page can place a frame of its own:
  // every text is escaped and Markdown's raw HTML is off, so the only frame is the renderer's `/v/`.
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const FILE_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'";

/** A verified PDF for the browser's viewer: no sandbox, which the viewer will not run in, and framed by this origin alone. */
const PDF_CSP = "default-src 'none'; frame-ancestors 'self'";

const NOT_FOUND_BODY =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Not available · Player One</title></head><body><p>This share has ended, or the link is wrong. Ask whoever sent it to you for a new link.</p></body></html>';

// Built on first use, never at module scope: the limiter starts an interval.
let reads: AuthRateLimiter | null = null;

function readLimiter(): AuthRateLimiter {
  reads ??= createAuthRateLimiter({
    maxAttempts: READONLY_READS_PER_MINUTE,
    windowMs: 60_000,
    lockoutMs: 60_000,
    exemptLoopback: false,
  });
  return reads;
}

/** For a test that wants the next case to start from an empty counter. */
export function resetReadonlyReadLimitForTests(): void {
  reads?.dispose();
  reads = null;
}

function send(
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: string | Buffer,
  head: boolean,
): true {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  res.writeHead(status, { ...COMMON_HEADERS, ...headers, "Content-Length": String(bytes.length) });
  res.end(head ? undefined : bytes);
  return true;
}

function notFound(req: IncomingMessage, res: ServerResponse, head: boolean, charge: boolean): true {
  if (charge) {
    chargeA2aPeerRateLimit(req, A2A_PEER_RATE_LIMIT_SCOPES.shareRead);
  }
  return send(
    res,
    404,
    { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'" },
    NOT_FOUND_BODY,
    head,
  );
}

function tooMany(res: ServerResponse, retryAfterSeconds: number, head: boolean): true {
  return send(
    res,
    429,
    { "Content-Type": "text/plain; charset=utf-8", "Retry-After": String(retryAfterSeconds) },
    "Too many requests. Wait a minute and try again.",
    head,
  );
}

/**
 * The last few snapshots read, parsed, and their pages drawn: a page with many
 * images is one parse, and a busy link is no load on the gateway's loop. Keyed
 * by the copy and when it was taken, so Update copy is read afresh; a page is
 * kept per link generation, since its file links carry the token.
 */
const CACHE_MAX = 8;
type Cached = { snapshot: ReadonlySnapshot; page: { key: string; html: string } | null };
const cache = new Map<string, Cached>();

async function cachedSnapshot(copy: ReadonlyCopyRecord): Promise<Cached | null> {
  const key = `${copy.localId}:${copy.snapshotAt ?? 0}:${copy.rev}`;
  const held = cache.get(key);
  if (held) {
    cache.delete(key);
    cache.set(key, held);
    return held;
  }
  const snapshot = await readReadonlySnapshot(copy.localId);
  if (!snapshot) {
    return null;
  }
  const entry: Cached = { snapshot, page: null };
  cache.set(key, entry);
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
  return entry;
}

function pageKey(copy: ReadonlyCopyRecord): string {
  return `${copy.linkGeneration}:${copy.live ? "live" : "copy"}:${copy.access}:${copy.excluded.toSorted().join(",")}`;
}

/** How the page is drawn for this copy now: read from the row at each request. */
function modeOf(copy: ReadonlyCopyRecord, version: string) {
  return { live: copy.live, access: copy.access, version, excluded: copy.excluded, localId: copy.localId };
}

/**
 * What a page is drawn from, as a short opaque name: the snapshot and how the
 * copy is opened, plus the file for a preview. It is the page's ETag and the
 * version a Live page asks with; it says nothing of the copy or its token.
 */
function versionOf(copy: ReadonlyCopyRecord, file = ""): string {
  return createHash("sha256")
    .update(`${copy.localId}:${copy.snapshotAt ?? 0}:${copy.rev}:${pageKey(copy)}:${file}`)
    .digest("base64url")
    .slice(0, 22);
}

function pageOf(entry: Cached, copy: ReadonlyCopyRecord, token: string, version: string): string {
  const key = pageKey(copy);
  if (entry.page?.key !== key) {
    entry.page = {
      key,
      html: renderReadonlyPage(entry.snapshot, token, modeOf(copy, version)),
    };
  }
  return entry.page.html;
}

/** A Live page asking whether it is still current: it names the version it was drawn at. */
function askedWith(req: IncomingMessage): string | null {
  const raw = req.headers["if-none-match"];
  return typeof raw === "string" ? raw.trim() : null;
}

/** The page is still what the asker holds: a 304, no body, and no view counted. */
function notModified(res: ServerResponse, etag: string, csp: string): true {
  res.writeHead(304, { ...COMMON_HEADERS, ETag: etag, "Content-Security-Policy": csp });
  res.end();
  return true;
}

/**
 * The gate of a copy for people signed in to this instance. The signin path
 * spends a one-time code and sets the copy's cookie; any other request needs
 * that cookie, and without it a page or a preview is sent to the instance's
 * own `/read/<token>` (its sign-in, then a code) and a file is the usual 404.
 * Answers true when it answered the request itself.
 */
function signedInGate(
  req: IncomingMessage,
  res: ServerResponse,
  copy: ReadonlyCopyRecord,
  parsed: ReadonlyRequest,
  now: number,
  head: boolean,
): boolean {
  if (parsed.kind === "signin") {
    // A HEAD, a prefetch's check, never spends the code.
    if (head) {
      return redirect(res, `/read/${parsed.token}`, head);
    }
    const code = readonlySigninCode(req.url);
    const session = code ? redeemReadonlySigninCode(code, copy, now) : null;
    if (!session) {
      return redirect(res, `/read/${parsed.token}`, head);
    }
    const secure =
      (resolveA2aExpectedOrigin()?.startsWith("https:") ?? false) || req.headers["x-forwarded-proto"] === "https";
    return redirect(res, `${READONLY_ROUTE_PREFIX}/${parsed.token}`, head, {
      "Set-Cookie": readonlySessionCookie(parsed.token, session, secure),
    });
  }
  if (hasReadonlySession(req.headers.cookie, copy, now)) {
    return false;
  }
  if (parsed.kind === "file" || parsed.kind === "view") {
    return notFound(req, res, head, false);
  }
  return redirect(res, `/read/${parsed.token}`, head);
}

function redirect(res: ServerResponse, location: string, head: boolean, extra: Record<string, string> = {}): true {
  return send(res, 302, { Location: location, "Content-Type": "text/plain; charset=utf-8", ...extra }, "", head);
}

/** For a test that wants every read to go to the disk. */
export function resetReadonlyPageCacheForTests(): void {
  cache.clear();
}

function liveCopy(token: string, now: number): ReadonlyCopyRecord | null {
  const digest = shareLinkDigest(token);
  const copy = digest ? findReadonlyCopyByDigest(digest) : null;
  if (!copy || copy.state !== "active" || (copy.expiresAt !== null && copy.expiresAt <= now)) {
    return null;
  }
  return copy;
}

export async function readonlyHttpHandler(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const path = (req.url ?? "").split("?")[0] ?? "";
  // path-comparison-allow: a URL route prefix on a request path, not a filesystem path
  if (path !== READONLY_ROUTE_PREFIX && !path.startsWith(`${READONLY_ROUTE_PREFIX}/`)) {
    return false;
  }
  const method = (req.method ?? "").toUpperCase();
  const head = method === "HEAD";
  if (method !== "GET" && !head) {
    return send(res, 405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" }, "", head);
  }
  const misses = checkA2aPeerRateLimit(req, A2A_PEER_RATE_LIMIT_SCOPES.shareRead);
  if (!misses.allowed) {
    return tooMany(res, misses.retryAfterSeconds, head);
  }
  const address = resolveA2aClientAddress(req);
  const verdict = readLimiter().check(address, READ_SCOPE);
  if (!verdict.allowed) {
    return tooMany(res, Math.ceil(verdict.retryAfterMs / 1000), head);
  }
  readLimiter().recordFailure(address, READ_SCOPE);

  const parsed = parseReadonlyPath(req.url);
  const now = Date.now();
  const copy = parsed ? liveCopy(parsed.token, now) : null;
  if (!parsed || !copy) {
    log.debug("evt=share-readonly-miss", { evt: "share-readonly-miss" });
    return notFound(req, res, head, true);
  }
  // A copy for people signed in to this instance: its own gate, read only for
  // a copy in that mode, so an anyone-link never reads a cookie (signin.ts).
  if (copy.access === "signed_in") {
    const gated = signedInGate(req, res, copy, parsed, now, head);
    if (gated) {
      return true;
    }
  } else if (parsed.kind === "signin") {
    return notFound(req, res, head, false);
  }
  const entry = await cachedSnapshot(copy);
  if (!entry) {
    return notFound(req, res, head, false);
  }
  const snapshot = entry.snapshot;

  const asked = askedWith(req);
  if (parsed.kind === "page") {
    const version = versionOf(copy);
    const etag = `"${version}"`;
    if (asked === etag) {
      return notModified(res, etag, PAGE_CSP);
    }
    const page = pageOf(entry, copy, parsed.token, version);
    if (!head && asked === null) {
      await countReadonlyView(copy.localId, now).catch(() => undefined);
    }
    return send(
      res,
      200,
      { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP, ETag: etag },
      page,
      head,
    );
  }
  if (parsed.kind === "signin") {
    return notFound(req, res, head, false);
  }
  // A file that left the copy, was never in it, or that the operator does not share is the same 404 as any miss.
  if (copy.excluded.includes(parsed.address)) {
    return notFound(req, res, head, false);
  }
  const index = findReadonlyFile(snapshot.files, parsed.address);
  const file = snapshot.files[index];
  // A Live preview asking while its snapshot is unchanged: the same file, unread.
  const version = versionOf(copy, parsed.address);
  const etag = `"${version}"`;
  if (parsed.kind === "preview" && file && asked === etag) {
    return notModified(res, etag, PAGE_CSP);
  }
  const bytes = file ? await readReadonlyFile(copy.localId, index, snapshot.filesDir) : null;
  if (!file || !bytes) {
    return notFound(req, res, head, false);
  }
  if (parsed.kind === "preview") {
    const mode = modeOf(copy, version);
    return send(
      res,
      200,
      { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP, ETag: etag },
      renderReadonlyPreview(snapshot, index, parsed.token, bytes, mode),
      head,
    );
  }
  if (parsed.kind === "view") {
    // Only a verified PDF, asked of the very bytes sent; any other file is the one 404 here.
    if (!isViewablePdf(file, bytes)) {
      return notFound(req, res, head, false);
    }
    return send(
      res,
      200,
      {
        "Content-Type": READONLY_PDF_TYPE,
        "Content-Disposition": buildContentDisposition(file.name, "inline"),
        "Content-Security-Policy": PDF_CSP,
        "X-Frame-Options": "SAMEORIGIN",
      },
      bytes,
      head,
    );
  }
  const inline = READONLY_INLINE_IMAGE_TYPES.has(file.mimeType);
  return send(
    res,
    200,
    {
      "Content-Type": inline ? file.mimeType : "application/octet-stream",
      "Content-Disposition": buildContentDisposition(file.name, inline ? "inline" : "attachment"),
      "Content-Security-Policy": FILE_CSP,
    },
    bytes,
    head,
  );
}
