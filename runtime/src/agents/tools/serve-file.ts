/**
 * Tool: serve_file
 *
 * Serves ephemeral, short-lived URLs for temporary content (QR codes, one-time
 * previews). Files are accessible at /__files__/<token>/<filename> with no
 * additional auth (the token IS the auth). Auto-expires after a configurable TTL
 * (max 60 min) and is lost on runtime restart.
 *
 * NOT for delivering persistent content to users. For documents, images, videos,
 * audio, and anything the user should keep or revisit, use workspace_write_file
 * instead -- workspace files are persistent, viewable in the UI's built-in
 * viewers (video player, audio player, PDF viewer, etc.), and shareable via
 * workspace:// links that render as clickable cards in chat.
 */

import * as crypto from "crypto";
import * as fsSync from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import { resolveManagedEasyTmpDir } from "../../infra/managed-temp.js";
import { dispatchInstanceTransfer } from "../../instance-transfer/index.js";
import { tryServeMountedSite, tryServeMountedSitePost } from "./host-site.js";

// ── Types ────────────────────────────────────────────────────────────────

interface ServedFile {
  token: string;
  filePath: string;
  contentType: string;
  filename: string;
  createdAt: number;
  expiresAt: number;
  /**
   * The file was created for this serve (write_and_serve's copy, a QR image,
   * a backup part) and goes when the serve ends. A file served where it
   * already was is never deleted: `serve` points at the caller's own path,
   * usually a workspace file (#856).
   */
  ownsFile: boolean;
}

// ── In-memory store (singleton via globalThis) ───────────────────────────

function getStore(): Map<string, ServedFile> {
  const g = globalThis as any;
  if (!g.__serveFileStore) {
    g.__serveFileStore = new Map<string, ServedFile>();
  }
  return g.__serveFileStore;
}

function getServeDir(): string {
  return resolveManagedEasyTmpDir();
}

// Periodic cleanup (every 60s, guarded by globalThis)
function ensureCleanupTimer() {
  const g = globalThis as any;
  if (g.__serveFileCleanup) {
    return;
  }
  g.__serveFileCleanup = true;
  const timer = setInterval(() => {
    const store = getStore();
    const now = Date.now();
    for (const [token, entry] of store) {
      if (entry.expiresAt < now) {
        store.delete(token);
        releaseServedFile(entry);
      }
    }
  }, 60_000);
  timer.unref();
}

/** End a serve: delete the file only when the serve created it (#856). */
function releaseServedFile(entry: ServedFile): void {
  if (entry.ownsFile) {
    fs.unlink(entry.filePath).catch(() => {});
  }
}

// ── Core functions (shared between tool and HTTP handler) ────────────────

export function serveFilePath(
  filePath: string,
  opts?: {
    contentType?: string;
    filename?: string;
    ttlMinutes?: number;
    /** Override the default 60-minute cap (e.g. backup exports want 24h). */
    maxTtlMinutes?: number;
    /**
     * The caller created this file for the serve and hands it over: it is
     * deleted when the serve ends. Omit it for a file that exists in its own
     * right, which the serve must never touch (#856).
     */
    ownsFile?: boolean;
  },
): ServedFile {
  ensureCleanupTimer();
  const store = getStore();
  const token = crypto.randomBytes(16).toString("hex");
  const filename = opts?.filename || path.basename(filePath);
  const contentType = opts?.contentType || guessMime(filename);
  const maxMs = (opts?.maxTtlMinutes ?? 60) * 60_000;
  const ttl = Math.min(Math.max((opts?.ttlMinutes ?? 10) * 60_000, 60_000), maxMs);

  const entry: ServedFile = {
    token,
    filePath,
    contentType,
    filename,
    createdAt: Date.now(),
    expiresAt: Date.now() + ttl,
    ownsFile: opts?.ownsFile === true,
  };
  store.set(token, entry);
  return entry;
}

export function serveBase64(
  base64: string,
  opts: { contentType: string; filename: string; ttlMinutes?: number },
): ServedFile {
  const dir = getServeDir();
  const ext = opts.filename.includes(".") ? "" : mimeToExt(opts.contentType);
  const outName = `${crypto.randomBytes(8).toString("hex")}-${opts.filename}${ext}`;
  const outPath = path.join(dir, outName);
  const buf = Buffer.from(base64, "base64");
  fsSync.writeFileSync(outPath, buf);
  return serveFilePath(outPath, { ...opts, ownsFile: true });
}

export function getServedFile(token: string): ServedFile | undefined {
  const store = getStore();
  const entry = store.get(token);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt < Date.now()) {
    store.delete(token);
    releaseServedFile(entry);
    return undefined;
  }
  return entry;
}

export function listServedFiles(): ServedFile[] {
  const store = getStore();
  const now = Date.now();
  const result: ServedFile[] = [];
  for (const [token, entry] of store) {
    if (entry.expiresAt < now) {
      store.delete(token);
      releaseServedFile(entry);
    } else {
      result.push(entry);
    }
  }
  return result;
}

export function removeServedFile(token: string): boolean {
  const store = getStore();
  const entry = store.get(token);
  if (!entry) {
    return false;
  }
  store.delete(token);
  releaseServedFile(entry);
  return true;
}

// ── HTTP handler (registered as plugin route) ────────────────────────────

export async function serveFileHttpHandler(req: any, res: any) {
  if (await dispatchInstanceTransfer(req, res)) {
    return;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  // /__files__/<token>[/<...rest>]. Use a regex rather than split() so we
  // preserve the trailing-slash state of the rest segment (host-site needs
  // it for relative-link resolution).
  const m = url.pathname.match(/^\/__files__\/([^/]+)(\/.*)?$/);
  if (!m) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return;
  }
  const token = decodeURIComponent(m[1] ?? "");
  const rest = m[2];

  // host_site mounts share the /__files__ namespace (same 16-byte hex token
  // shape). Dispatch first; if the token isn't a site mount, fall through to
  // the ephemeral single-file lookup below. POSTs go to a separate dispatcher
  // -- only site mounts accept POST (at /__post__); ephemeral files are GET only.
  const method = (req.method || "GET").toUpperCase();
  if (method === "POST") {
    if (await tryServeMountedSitePost(token, rest, req, res)) {
      return;
    }
    res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET" });
    res.end("POST not supported for this path");
    return;
  }
  if (await tryServeMountedSite(token, rest, url.pathname, res)) {
    return;
  }

  const entry = getServedFile(token);
  if (!entry) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("File not found or expired");
    return;
  }

  // Stream the file to the client instead of reading it whole. This served a
  // 500 MB asset by holding all 500 MB in the runtime, synchronously, blocking
  // the event loop for the duration. Streaming imposes no size limit -- it just
  // stops the file passing through memory in one piece.
  let stat: fsSync.Stats;
  try {
    stat = fsSync.statSync(entry.filePath);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("File not found on disk");
    return;
  }

  res.writeHead(200, {
    "Content-Type": entry.contentType,
    "Content-Disposition": `inline; filename="${entry.filename}"`,
    "Cache-Control": "no-cache, no-store",
    "Content-Length": stat.size,
  });

  const stream = fsSync.createReadStream(entry.filePath);
  // A read error after headers are sent can only be signalled by destroying the
  // response; the client sees a truncated body, which is the honest outcome.
  stream.on("error", () => {
    res.destroy();
  });
  stream.pipe(res);
}

// ── Tool definition ──────────────────────────────────────────────────────

const ServeFileInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["serve", "write_and_serve", "list", "remove"],
      description:
        "serve: make an existing file accessible via URL. write_and_serve: decode base64 content and serve it. list: show all currently served files. remove: stop serving a file.",
    },
    path: {
      type: "string",
      description: "Absolute path to file on disk (for 'serve' action).",
    },
    base64: {
      type: "string",
      description:
        "Base64-encoded file content (for 'write_and_serve'). WARNING: for large files (>4KB), use 'serve' with a file path instead -- LLM output may truncate large base64 strings.",
    },
    contentType: {
      type: "string",
      description: "MIME type, e.g. 'image/png', 'application/pdf'. Auto-detected from filename if omitted.",
    },
    filename: {
      type: "string",
      description: "Display filename for the served file.",
    },
    ttlMinutes: {
      type: "number",
      description: "How long to serve the file (1-60 minutes, default 10).",
    },
    token: {
      type: "string",
      description: "Token of file to remove (for 'remove' action).",
    },
  },
} as const;

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(code: string, message: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ error: code, message }) }] };
}

export function createServeFileTool() {
  return {
    name: "serve_file",
    label: "Serve File",
    description:
      "Serve a temporary, short-lived URL for ephemeral content (QR codes, one-time previews). Files auto-expire after the TTL (max 60 min) and are lost on gateway restart. Do NOT use this for delivering documents, images, videos, or any content the user should keep or revisit -- use workspace_write_file instead and share the workspace:// link.",
    parameters: ServeFileInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const action = params.action as string;
      try {
        switch (action) {
          case "serve": {
            const filePath = params.path as string;
            if (!filePath) {
              return fail("missing_params", "path is required for serve action");
            }
            try {
              await fs.access(filePath);
            } catch {
              return fail("file_not_found", `File not found: ${filePath}`);
            }
            const entry = serveFilePath(filePath, {
              contentType: params.contentType as string | undefined,
              filename: params.filename as string | undefined,
              ttlMinutes: params.ttlMinutes as number | undefined,
            });
            return ok({
              url: `/__files__/${entry.token}/${encodeURIComponent(entry.filename)}`,
              token: entry.token,
              filename: entry.filename,
              contentType: entry.contentType,
              expiresAt: new Date(entry.expiresAt).toISOString(),
              hint: "Give the user the full URL: https://<domain>/__files__/...",
            });
          }

          case "write_and_serve": {
            const base64 = params.base64 as string;
            const filename = params.filename as string;
            const contentType = params.contentType as string;
            if (!base64 || !filename) {
              return fail("missing_params", "base64 and filename required");
            }
            const entry = serveBase64(base64, {
              contentType: contentType || guessMime(filename),
              filename,
              ttlMinutes: params.ttlMinutes as number | undefined,
            });
            return ok({
              url: `/__files__/${entry.token}/${encodeURIComponent(entry.filename)}`,
              token: entry.token,
              filename: entry.filename,
              contentType: entry.contentType,
              expiresAt: new Date(entry.expiresAt).toISOString(),
            });
          }

          case "list": {
            const files = listServedFiles();
            return ok({
              files: files.map((f) => ({
                token: f.token,
                filename: f.filename,
                contentType: f.contentType,
                url: `/__files__/${f.token}/${encodeURIComponent(f.filename)}`,
                expiresAt: new Date(f.expiresAt).toISOString(),
              })),
            });
          }

          case "remove": {
            const token = params.token as string;
            if (!token) {
              return fail("missing_params", "token is required for remove action");
            }
            const removed = removeServedFile(token);
            return ok({ removed });
          }

          default:
            return fail("unknown_action", `Unknown action: ${action}`);
        }
      } catch (err: any) {
        return fail("error", err.message);
      }
    },
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────

function guessMime(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".html": "text/html",
    ".htm": "text/html",
    ".json": "application/json",
    ".txt": "text/plain",
    ".css": "text/css",
    ".js": "application/javascript",
    ".mp3": "audio/mpeg",
    ".mp4": "video/mp4",
    ".wav": "audio/wav",
    ".zip": "application/zip",
  };
  return map[ext] || "application/octet-stream";
}

function mimeToExt(mime: string): string {
  const map: Record<string, string> = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "application/pdf": ".pdf",
    "text/html": ".html",
    "text/plain": ".txt",
  };
  return map[mime] || "";
}
