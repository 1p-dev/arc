import { createReadStream } from "fs";
import { stat } from "fs/promises";
import type { IncomingMessage, ServerResponse } from "http";
import * as path from "path";
import { randomUUID } from "crypto";
import { timingSafeEqual, createHmac } from "crypto";
import { workspaceGet } from "./tools/workspace-manager.js";

const { join, extname, resolve, sep } = path;

const DIST = resolve(__dirname, "../../ui/dist");
const PREFIX = "/__jobs__";
const WORKSPACE_FILE_PATH = "/__jobs__/workspace-file";
const ARTIFACT_HTML_PATH = "/__jobs__/artifact-html";

// In-memory store for HTML artifact content, keyed by random ID.
// Entries expire after 30 minutes to avoid unbounded growth.
const ARTIFACT_TTL_MS = 30 * 60 * 1000;
const artifactStore = new Map<string, { html: string; expires: number }>();

function pruneExpiredArtifacts() {
  const now = Date.now();
  for (const [id, entry] of artifactStore) {
    if (now > entry.expires) artifactStore.delete(id);
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
};

const WORKSPACE_MIME: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".m4a": "audio/mp4",
  ".opus": "audio/opus",
  ".weba": "audio/webm",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".ogv": "video/ogg",
  ".webm": "video/webm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
};

function getGatewayToken(): string | undefined {
  return (
    process.env.OPENCLAW_GATEWAY_TOKEN?.trim() ||
    process.env.CLAWDBOT_GATEWAY_TOKEN?.trim() ||
    undefined
  );
}

function timingSafeCompare(a: string, b: string): boolean {
  try {
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    if (ba.length !== bb.length) return false;
    return timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

/** HMAC-SHA256 of message using secret, returned as hex. */
function hmacHex(secret: string, message: string): string {
  return createHmac("sha256", secret).update(message).digest("hex");
}

/**
 * Accepts two forms of auth:
 *   1. Authorization: Bearer <rawToken>  (existing behaviour, kept for server-side callers)
 *   2. ?token=<hmac>  where hmac = HMAC-SHA256(rawToken, "<window>:<workspaceId>:<path>")
 *      window = floor(unix_seconds / 300)  -- 5-minute window
 *      The previous window is also accepted to handle boundary edge cases.
 */
function checkAuth(req: any, url: URL): boolean {
  const secret = getGatewayToken();
  if (!secret) return false;

  // 1. Bearer header (backward compat)
  const authHeader: string | undefined = req.headers?.["authorization"];
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
  if (bearer && timingSafeCompare(secret, bearer)) return true;

  // 2. HMAC query-param token
  const token = url.searchParams.get("token");
  if (!token) return false;

  const workspaceId = url.searchParams.get("workspaceId") ?? "";
  const filePath = url.searchParams.get("path") ?? "";
  const now = Math.floor(Date.now() / 1000);
  const window = Math.floor(now / 300);

  // Accept current and previous window
  for (const w of [window, window - 1]) {
    const expected = hmacHex(secret, `${w}:${workspaceId}:${filePath}`);
    if (timingSafeCompare(expected, token)) return true;
  }

  return false;
}

function workspaceFileMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return WORKSPACE_MIME[ext] ?? "application/octet-stream";
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Range",
  "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length",
  // Signed-URL requests use query-param auth -- no preflight needed.
  // Bearer header requests still trigger preflight; headers above cover both.
};

async function handleWorkspaceFile(req: any, res: any, url: URL): Promise<void> {
  // Handle CORS preflight (triggered by the Authorization header).
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (!checkAuth(req, url)) {
    res.writeHead(401, { ...CORS_HEADERS, "Content-Type": "text/plain", "WWW-Authenticate": "Bearer" });
    res.end("Unauthorized");
    return;
  }

  const workspaceId = url.searchParams.get("workspaceId");
  const filePath = url.searchParams.get("path");

  if (!workspaceId || !filePath) {
    res.writeHead(400, { ...CORS_HEADERS, "Content-Type": "text/plain" });
    res.end("Missing workspaceId or path");
    return;
  }

  const workspace = await workspaceGet(workspaceId).catch(() => null);
  if (!workspace) {
    res.writeHead(404, { ...CORS_HEADERS, "Content-Type": "text/plain" });
    res.end("Workspace not found");
    return;
  }

  const workspaceBase = workspace.localPath;
  if (!workspaceBase) {
    res.writeHead(404, { ...CORS_HEADERS, "Content-Type": "text/plain" });
    res.end("Workspace has no local path");
    return;
  }

  // Sanitise the file path (prevent path traversal)
  const normalised = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const abs = resolve(workspaceBase, normalised);
  const rootPrefix = `${resolve(workspaceBase)}${sep}`;
  if (abs !== resolve(workspaceBase) && !abs.startsWith(rootPrefix)) {
    res.writeHead(403, { ...CORS_HEADERS, "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }

  try {
    const fileStat = await stat(abs);
    if (!fileStat.isFile()) {
      res.writeHead(400, { ...CORS_HEADERS, "Content-Type": "text/plain" });
      res.end("Not a file");
      return;
    }
  } catch {
    res.writeHead(404, { ...CORS_HEADERS, "Content-Type": "text/plain" });
    res.end("File not found");
    return;
  }

  const mime = workspaceFileMime(abs);
  const fileSize = (await stat(abs)).size;
  const rangeHeader = req.headers?.["range"] as string | undefined;

  if (rangeHeader) {
    // Parse "bytes=start-end"
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match) {
      res.writeHead(416, { ...CORS_HEADERS, "Content-Range": `bytes */${fileSize}` });
      res.end();
      return;
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
    if (start > end || start >= fileSize) {
      res.writeHead(416, { ...CORS_HEADERS, "Content-Range": `bytes */${fileSize}` });
      res.end();
      return;
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      ...CORS_HEADERS,
      "Content-Type": mime,
      "Content-Length": chunkSize,
      "Content-Range": `bytes ${start}-${end}/${fileSize}`,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    });
    createReadStream(abs, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      ...CORS_HEADERS,
      "Content-Type": mime,
      "Content-Length": fileSize,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    });
    createReadStream(abs).pipe(res);
  }
}

/** POST: store HTML, return ID. GET: serve HTML by ID (no parent CSP). */
async function handleArtifactHtml(req: any, res: any, url: URL): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (req.method === "POST") {
    if (!checkAuth(req, url)) {
      res.writeHead(401, { ...CORS_HEADERS, "Content-Type": "text/plain" });
      res.end("Unauthorized");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const html = Buffer.concat(chunks).toString("utf8");

    pruneExpiredArtifacts();
    const id = randomUUID();
    artifactStore.set(id, { html, expires: Date.now() + ARTIFACT_TTL_MS });

    res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "application/json" });
    res.end(JSON.stringify({ id }));
    return;
  }

  if (req.method === "GET") {
    const id = url.searchParams.get("id");
    if (!id) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Missing id");
      return;
    }
    const entry = artifactStore.get(id);
    if (!entry || Date.now() > entry.expires) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    // Serve with permissive CSP so inline scripts work
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:",
      "Cache-Control": "no-store",
    });
    res.end(entry.html);
    return;
  }

  res.writeHead(405, { "Content-Type": "text/plain" });
  res.end("Method not allowed");
}

export async function jobsHttpHandler(req: any, res: any): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!url.pathname.startsWith(PREFIX)) return false;

  // Workspace binary file streaming endpoint -- must be checked before the
  // static file handler because the path has no extension and would otherwise
  // fall through to index.html.
  if (url.pathname === WORKSPACE_FILE_PATH) {
    await handleWorkspaceFile(req, res, url);
    return true;
  }

  if (url.pathname === ARTIFACT_HTML_PATH) {
    await handleArtifactHtml(req, res, url);
    return true;
  }

  let rel = url.pathname.slice(PREFIX.length) || "/index.html";
  if (rel === "/") rel = "/index.html";
  if (!extname(rel)) rel = "/index.html";

  const abs = resolve(DIST, "." + rel);
  if (!abs.startsWith(DIST)) {
    res.writeHead(403);
    res.end("Forbidden");
    return true;
  }

  try {
    await stat(abs);
  } catch {
    const idx = join(DIST, "index.html");
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    createReadStream(idx).pipe(res);
    return true;
  }

  const mime = MIME[extname(abs)] ?? "application/octet-stream";
  const cache = mime === "text/html" ? "no-store" : "public, max-age=31536000, immutable";
  res.writeHead(200, { "Content-Type": mime, "Cache-Control": cache });
  createReadStream(abs).pipe(res);
  return true;
}
