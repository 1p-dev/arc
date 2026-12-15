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
import { Readable } from "stream";
import { tryServeAppInstance } from "../../apps/app-serve.js";
import {
  contentOriginLocation,
  hostedDeliveryFor,
  hostedDocumentPolicy,
  mayRunAsPage,
} from "../../gateway/content-origin.js";
import { registerMaintenanceJob } from "../../gateway/maintenance-scheduler.js";
import {
  resolveByteRange,
  satisfiedContentRange,
  unsatisfiedContentRange,
} from "../../gateway/player-one-http/byte-range.js";
import { AgentProtectedPathError, createAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import { resolveManagedPlayerOneTmpDir } from "../../infra/managed-temp.js";
import { isPathInside } from "../../infra/path-guards.js";
import { dispatchInstanceTransfer } from "../../instance-transfer/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isCrossedContentPath } from "../../sharing/paths.js";
import { requireWorkspacePathAccess, type WorkspaceCallerContext } from "../../workspaces/access.js";
import { tryAnswerMountedSitePreflight, tryServeMountedSite, tryServeMountedSitePost } from "./host-site.js";

const log = createSubsystemLogger("serve-file");

/**
 * The longest any serve URL lives unless a runtime caller raises it for a file
 * it created (a backup export). The URL is unauthenticated: the token is the
 * whole of its protection.
 */
const MAX_SERVE_TTL_MINUTES = 60;

/** A serve token: 16 random bytes in hex, the whole of a link's protection. */
const SERVE_TOKEN_RE = /^[0-9a-f]{32}$/;

// ── Types ────────────────────────────────────────────────────────────────

/**
 * One piece of a served file made of several, in order: bytes held here (a
 * tar header, padding), or the whole of a file on disk, which must still have
 * the size it had when the serve was made.
 */
export type ServedSegment = { kind: "bytes"; data: Buffer } | { kind: "file"; path: string; size: number };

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
  /** Strong validator the caller vouches for (a backup part's SHA-256); otherwise derived from the file's identity. */
  etag?: string;
  /** How the browser should treat it: shown in place, or saved (backup parts). */
  disposition: "inline" | "attachment";
  /** Called once when every byte of the file has been sent, over one response or several ranges. */
  onServedInFull?: () => void;
  /** Byte ranges sent in full so far, `[start, endExclusive)`, merged. */
  servedRanges: Array<[number, number]>;
  /** True once `onServedInFull` has fired. */
  servedInFull: boolean;
  /** Called on every GET of the file, before its bytes are sent (a rolling backup learns the next part was asked for). */
  onRequested?: () => void;
  /**
   * A file assembled from these pieces as it is sent (a backup's set as one
   * tar), never written out: `filePath` is then only a label. Its byte offsets
   * are fixed, so `Range` resumes it like any other file.
   */
  segments?: ServedSegment[];
  /**
   * The agent that asked for this serve. The tool's `list` and `remove` see
   * only the calling agent's own entries. A serve the runtime made for itself
   * (a WhatsApp login QR, a backup export part) has no owner, so no agent can
   * list or remove it: its link is handed to whoever asked for it and to
   * nobody else.
   */
  ownerAgentId?: string;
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
  return resolveManagedPlayerOneTmpDir();
}

/** The expired-serve sweep's job on the gateway's maintenance scheduler (#13). */
export const SERVED_FILE_CLEANUP_JOB = "served-file-cleanup";

/** Ends every serve past its time, deleting the file of each one that made its own copy. */
function sweepExpiredServes(): void {
  const store = getStore();
  const now = Date.now();
  for (const [token, entry] of store) {
    if (entry.expiresAt < now) {
      store.delete(token);
      releaseServedFile(entry);
    }
  }
}

// The sweep runs once a minute as a job on the gateway's maintenance
// scheduler, registered on the first serve and kept for the life of the
// process. The registration's unregister is held on globalThis, so a second
// module graph finds it and does not register the job again.
function ensureCleanupJob() {
  const g = globalThis as { __serveFileCleanup?: () => void };
  if (g.__serveFileCleanup) {
    return;
  }
  try {
    g.__serveFileCleanup = registerMaintenanceJob({
      name: SERVED_FILE_CLEANUP_JOB,
      label: "Served file cleanup",
      description: "Ends file links whose time is up, and deletes the copies made for them.",
      intervalMs: 60_000,
      run: sweepExpiredServes,
    });
  } catch (err) {
    // A serve must not fail because its sweep could not be scheduled: an
    // expired link still answers 404, and the next serve tries again.
    log.warn(`served-file sweep not scheduled: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** End a serve: delete the file only when the serve created it (#856). */
function releaseServedFile(entry: ServedFile): void {
  if (entry.ownsFile) {
    fs.unlink(entry.filePath).catch(() => {});
  }
}

// ── Core functions (shared between tool and HTTP handler) ────────────────

/**
 * Serve a file the RUNTIME created (write_and_serve's copy, the WhatsApp QR
 * image, a backup export part), with no agent check. Never hand it a path an
 * agent supplied: an agent's path goes through `serveAgentFile`, which the
 * tool's `serve` action is the only caller of (#864).
 */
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
    /** Who asked, for the serve log line: an agent id, or the runtime caller. */
    servedFor?: string;
    /**
     * Serve under this token rather than a fresh one: a runtime caller that
     * persisted its link (a backup part) re-serves after a restart and the
     * link, and a download resuming on it, keep working. Ignored unless it has
     * the token shape and is free.
     */
    token?: string;
    /** Strong validator for `ETag`, e.g. the file's SHA-256. */
    etag?: string;
    /** `attachment` makes a browser save it; defaults to `inline`. */
    disposition?: "inline" | "attachment";
    /** Called once when every byte has been sent (a rolling backup deletes the part). */
    onServedInFull?: () => void;
    /** Called on every GET of the file (a rolling backup keeps the previous part until the next is asked for). */
    onRequested?: () => void;
    /** The agent the serve belongs to; omitted for a serve the runtime owns. */
    ownerAgentId?: string;
  },
): ServedFile {
  ensureCleanupJob();
  const store = getStore();
  const token =
    opts?.token && SERVE_TOKEN_RE.test(opts.token) && !store.has(opts.token)
      ? opts.token
      : crypto.randomBytes(16).toString("hex");
  const filename = opts?.filename || path.basename(filePath);
  const contentType = opts?.contentType || guessMime(filename);
  const maxMs = (opts?.maxTtlMinutes ?? MAX_SERVE_TTL_MINUTES) * 60_000;
  const ttl = Math.min(Math.max((opts?.ttlMinutes ?? 10) * 60_000, 60_000), maxMs);

  const entry: ServedFile = {
    token,
    filePath,
    contentType,
    filename,
    createdAt: Date.now(),
    expiresAt: Date.now() + ttl,
    ownsFile: opts?.ownsFile === true,
    ...(opts?.etag ? { etag: opts.etag } : {}),
    disposition: opts?.disposition ?? "inline",
    ...(opts?.onServedInFull ? { onServedInFull: opts.onServedInFull } : {}),
    servedRanges: [],
    servedInFull: false,
    ...(opts?.onRequested ? { onRequested: opts.onRequested } : {}),
    ...(opts?.ownerAgentId ? { ownerAgentId: opts.ownerAgentId } : {}),
  };
  store.set(token, entry);
  log.info(
    `serve_file: ${opts?.servedFor ?? "runtime"} served ${filePath} as ${filename} until ` +
      `${new Date(entry.expiresAt).toISOString()} (token ${token.slice(0, 8)}...)`,
  );
  return entry;
}

/**
 * Serve a file the RUNTIME assembles from pieces as it sends it (a backup's
 * finished set as one tar), with no agent check and no file of its own: the
 * pieces' files belong to their own serves and are never deleted by this one.
 * The caller vouches for a strong `etag` covering every piece, so a resumed
 * download is never stitched from two different sets. Never hand it a path an
 * agent supplied.
 */
export function serveCompositeFile(
  segments: ServedSegment[],
  opts: {
    filename: string;
    contentType: string;
    etag: string;
    ttlMinutes: number;
    maxTtlMinutes: number;
    servedFor: string;
    token?: string;
    disposition?: "inline" | "attachment";
  },
): ServedFile {
  const served = serveFilePath(`composite:${opts.filename}`, {
    filename: opts.filename,
    contentType: opts.contentType,
    ttlMinutes: opts.ttlMinutes,
    maxTtlMinutes: opts.maxTtlMinutes,
    ownsFile: false,
    servedFor: opts.servedFor,
    etag: opts.etag,
    disposition: opts.disposition ?? "attachment",
    ...(opts.token ? { token: opts.token } : {}), // secret-scan-ok: a link id, not a credential
  });
  served.segments = segments.map((segment) => (segment.kind === "bytes" ? segment : { ...segment }));
  return served;
}

/** The total length of a composite serve, or null when one of its files is gone or has changed size. */
function compositeSize(segments: ServedSegment[]): number | null {
  let size = 0;
  for (const segment of segments) {
    if (segment.kind === "bytes") {
      size += segment.data.length;
      continue;
    }
    try {
      if (fsSync.statSync(segment.path).size !== segment.size) {
        return null;
      }
    } catch {
      return null;
    }
    size += segment.size;
  }
  return size;
}

/** Composite reads in progress, for tests: a reader the client left must not stay open. */
let openCompositeReads = 0;
export function compositeReadsOpenForTests(): number {
  return openCompositeReads;
}

/**
 * The bytes `[start, end]` of a composite serve, read piece by piece as they
 * are sent. A file that comes up short (it shrank after the size was taken)
 * throws, so the response ends broken rather than quietly shorter than its
 * Content-Length.
 */
async function* compositeBytes(segments: ServedSegment[], start: number, end: number): AsyncGenerator<Buffer> {
  openCompositeReads += 1;
  try {
    let offset = 0;
    for (const segment of segments) {
      const length = segment.kind === "bytes" ? segment.data.length : segment.size;
      const from = Math.max(start, offset);
      const to = Math.min(end, offset + length - 1);
      if (from <= to) {
        if (segment.kind === "bytes") {
          yield segment.data.subarray(from - offset, to - offset + 1);
        } else {
          let sent = 0;
          for await (const chunk of fsSync.createReadStream(segment.path, { start: from - offset, end: to - offset })) {
            sent += (chunk as Buffer).length;
            yield chunk as Buffer;
          }
          if (sent !== to - from + 1) {
            throw new Error(`serve_file: ${path.basename(segment.path)} changed while it was being sent`);
          }
        }
      }
      offset += length;
      if (offset > end) {
        return;
      }
    }
  } finally {
    openCompositeReads -= 1;
  }
}

/** Why an agent's serve was refused: a code the tool returns and a sentence for the agent. */
export class ServeFileRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ServeFileRefusal";
  }
}

/**
 * Serve a file an AGENT named, only when the agent could read it through its
 * own workspace tools (#864). The path must be absolute; its real location
 * (symlinks followed, `..` resolved) must be a regular file inside a
 * workspace the caller may use, inside that workspace's own real root, and
 * not one of the gateway's protected stores (config, credentials, sessions,
 * vault) even when a workspace contains it. The serve never owns the file.
 */
export async function serveAgentFile(
  requestedPath: string,
  context: WorkspaceCallerContext,
  opts?: { contentType?: string; filename?: string; ttlMinutes?: number },
): Promise<ServedFile> {
  if (!path.isAbsolute(requestedPath)) {
    throw new ServeFileRefusal(
      "path_not_absolute",
      `serve needs an absolute path to a workspace file, not '${requestedPath}'`,
    );
  }
  const lexical = path.resolve(requestedPath);
  let realPath: string;
  try {
    realPath = await fs.realpath(lexical);
  } catch {
    throw new ServeFileRefusal("file_not_found", `File not found: ${requestedPath}`);
  }
  if (!(await fs.stat(realPath)).isFile()) {
    throw new ServeFileRefusal("not_a_file", `Not a file: ${requestedPath}`);
  }
  try {
    await createAgentProtectedPathPolicy().assertPath({ path: realPath, operation: "serve" });
  } catch (error) {
    if (error instanceof AgentProtectedPathError) {
      throw new ServeFileRefusal("protected_path", error.message);
    }
    throw error;
  }
  let workspaceRoot: string;
  let workspaceTop: string;
  try {
    const access = await requireWorkspacePathAccess(lexical, context, "use");
    workspaceTop = access.workspace.localPath;
    workspaceRoot = path.resolve(access.workspace.localPath, access.basePath ?? "");
  } catch {
    throw new ServeFileRefusal(
      "outside_workspace",
      `'${requestedPath}' is not in a workspace this agent can read. serve publishes workspace files only.`,
    );
  }
  // The access check reads the path as written; the file served is the real
  // one. A symlink inside the workspace that leads out of it stops here.
  const realRoot = await fs.realpath(workspaceRoot).catch(() => workspaceRoot);
  if (!isPathInside(realRoot, realPath)) {
    throw new ServeFileRefusal(
      "outside_workspace",
      `'${requestedPath}' leads outside its workspace. serve publishes workspace files only.`,
    );
  }
  // Bytes another Arc sent are never served: an `index.html` from a
  // share member's incoming send or the A2A transfer inbox, opened signed in,
  // would run on the gateway origin, the door hosting closed in finding 17
  // (sharing security code review FB-A2). Measured on the real path from the
  // workspace's own real root, as hosting measures it.
  const workspaceReal = await fs.realpath(workspaceTop).catch(() => workspaceTop);
  const fromWorkspace = path.relative(workspaceReal, realPath).split(path.sep).join("/");
  if (isCrossedContentPath(fromWorkspace)) {
    throw new ServeFileRefusal(
      "protected_path",
      "Files another Arc sent (a share's incoming folder, the transfer inbox) are never served.",
    );
  }
  if (opts?.filename !== undefined && !isSingleFileName(opts.filename)) {
    throw new ServeFileRefusal(
      "bad_filename",
      `filename must be a plain file name such as 'preview.png', not '${opts.filename}'`,
    );
  }
  return serveFilePath(realPath, {
    ...opts,
    maxTtlMinutes: MAX_SERVE_TTL_MINUTES,
    ownsFile: false,
    servedFor: `agent ${context.agentId ?? "unknown"}`,
    ownerAgentId: context.agentId,
  });
}

/**
 * A file name the runtime may write under: one plain path segment, with no
 * separator of either kind, no `.` or `..`, no drive or leading slash and no
 * control character (the name is also sent in a response header).
 */
function isSingleFileName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    // oxlint-disable-next-line no-control-regex -- a control character or separator in a file name is what this refuses.
    !/[\u0000-\u001f\u007f/\\]/.test(name) &&
    path.basename(name) === name &&
    !path.isAbsolute(name) &&
    !path.win32.isAbsolute(name)
  );
}

const SUPPORTS_NOFOLLOW = process.platform !== "win32" && "O_NOFOLLOW" in fsSync.constants;
/** Create a new file, never an existing one and never through a link. */
const OPEN_CREATE_NEW_FLAGS =
  fsSync.constants.O_WRONLY |
  fsSync.constants.O_CREAT |
  fsSync.constants.O_EXCL |
  (SUPPORTS_NOFOLLOW ? fsSync.constants.O_NOFOLLOW : 0);

/**
 * Write content for a serve into the runtime's serve folder, and serve it.
 * `filename` is the caller's (an agent's, for write_and_serve): it must be a
 * single file name, and the file is created inside the serve folder or not at
 * all. The serve owns the file and deletes it when it ends.
 */
export function serveBase64(
  base64: string,
  opts: { contentType: string; filename: string; ttlMinutes?: number; servedFor?: string; ownerAgentId?: string },
): ServedFile {
  if (!isSingleFileName(opts.filename)) {
    throw new ServeFileRefusal(
      "bad_filename",
      `filename must be a plain file name such as 'preview.png', not '${opts.filename}'`,
    );
  }
  const dir = path.resolve(getServeDir());
  const ext = opts.filename.includes(".") ? "" : mimeToExt(opts.contentType);
  const outName = `${crypto.randomBytes(8).toString("hex")}-${opts.filename}${ext}`;
  const outPath = path.join(dir, outName);
  if (path.dirname(outPath) !== dir || !isPathInside(dir, outPath)) {
    throw new ServeFileRefusal("bad_filename", `filename '${opts.filename}' does not name a file in the serve folder`);
  }
  const fd = fsSync.openSync(outPath, OPEN_CREATE_NEW_FLAGS, 0o600);
  let written = false;
  try {
    fsSync.writeFileSync(fd, Buffer.from(base64, "base64"));
    written = true;
  } finally {
    fsSync.closeSync(fd);
    if (!written) {
      fsSync.rmSync(outPath, { force: true });
    }
  }
  return serveFilePath(outPath, { ...opts, maxTtlMinutes: MAX_SERVE_TTL_MINUTES, ownsFile: true });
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

/** The live serves an agent made itself: never another agent's, never the runtime's. */
export function listAgentServedFiles(agentId: string | undefined): ServedFile[] {
  if (!agentId) {
    return [];
  }
  return listServedFiles().filter((entry) => entry.ownerAgentId === agentId);
}

/**
 * Moves a runtime serve's expiry later, never earlier: a backup's whole set
 * offers each part as it is written, then keeps every part's link until the
 * set's own expiry once it is complete. False for an unknown or expired
 * token, and for an agent's serve, which only its own TTL governs.
 */
export function extendServedFile(token: string, expiresAt: number): boolean {
  const entry = getServedFile(token);
  if (!entry || entry.ownerAgentId) {
    return false;
  }
  if (expiresAt > entry.expiresAt) {
    entry.expiresAt = expiresAt;
  }
  return true;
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

/**
 * End a serve for an agent, only when that agent made it. Another agent's
 * token and a runtime serve's token answer the same as an unknown one.
 */
export function removeAgentServedFile(agentId: string | undefined, token: string): boolean {
  const entry = getStore().get(token);
  if (!agentId || entry?.ownerAgentId !== agentId) {
    return false;
  }
  return removeServedFile(token);
}

// ── HTTP handler (registered as plugin route) ────────────────────────────

export async function serveFileHttpHandler(req: any, res: any) {
  // An agent-made page is served on its own host, sent there, or sandboxed
  // (gateway/content-origin.ts, 1p-dev/arc#61). The content host carries pages
  // only: an instance transfer is never answered there.
  const delivery = hostedDeliveryFor(req);
  if (delivery.kind !== "own-origin" && (await dispatchInstanceTransfer(req, res))) {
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
  // An open Arc app (`app_<hex>`, minted with its credential by `apps.session.mint`): its own handler, first, so an
  // app's address answers only as an app's, with its sandbox headers, on whatever method was asked.
  const ifNoneMatch = typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"] : undefined;
  if (
    await tryServeAppInstance({
      instanceId: token,
      restRaw: rest,
      urlPath: url.pathname,
      method,
      ifNoneMatch,
      res,
    })
  ) {
    return;
  }
  if (method === "POST") {
    if (await tryServeMountedSitePost(token, rest, req, res, delivery)) {
      return;
    }
    res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET" });
    res.end("POST not supported for this path");
    return;
  }
  if (method === "OPTIONS" && (await tryAnswerMountedSitePreflight(token, rest, req, res, delivery))) {
    return;
  }
  if (await tryServeMountedSite(token, rest, url.pathname, res, delivery, req.url)) {
    return;
  }

  const entry = getServedFile(token);
  if (!entry) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("File not found or expired");
    return;
  }

  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET, HEAD" });
    res.end("Method not allowed");
    return;
  }

  // A file served inline whose type is not known to be inert (HTML, SVG, any
  // XML, anything unknown or malformed: the type may be the agent's own
  // string) may run as a page, so it goes to the content host, or is
  // sandboxed here. Pictures, media and PDFs are served as before on either
  // host (a hosted page shows them by their root-relative link). A download,
  // a backup part among them, is never answered on the content host.
  const inlinePage = entry.disposition === "inline" && mayRunAsPage(entry.contentType);
  if (inlinePage && delivery.kind === "redirect") {
    res.writeHead(307, { Location: contentOriginLocation(delivery.origin, req.url), "Cache-Control": "no-store" });
    res.end();
    return;
  }
  if (entry.disposition === "attachment" && delivery.kind === "own-origin") {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("File not found or expired");
    return;
  }

  // Stream the file to the client instead of reading it whole. This served a
  // 500 MB asset by holding all 500 MB in the runtime, synchronously, blocking
  // the event loop for the duration. Streaming imposes no size limit -- it just
  // stops the file passing through memory in one piece.
  let stat: { size: number; mtimeMs: number; ino: number };
  if (entry.segments) {
    const size = compositeSize(entry.segments);
    if (size === null) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("File not found on disk");
      return;
    }
    stat = { size, mtimeMs: entry.createdAt, ino: 0 };
  } else {
    try {
      stat = fsSync.statSync(entry.filePath);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("File not found on disk");
      return;
    }
  }

  // One `bytes` range, a strong ETag and `If-Range`, so a broken download of a
  // backup part resumes where it stopped instead of starting a 512 MB part
  // again. `If-Range` that no longer matches means the file changed: the whole
  // file, never a range of a different one.
  const etag = servedFileEtag(entry, stat);
  const lastModified = new Date(stat.mtimeMs).toUTCString();
  const headers = (req.headers ?? {}) as Record<string, unknown>;
  const rangeHeader = typeof headers.range === "string" ? headers.range : undefined;
  const ifRange = typeof headers["if-range"] === "string" ? headers["if-range"] : undefined;
  const range =
    rangeHeader !== undefined && (ifRange === undefined || ifRangeMatches(ifRange, etag, lastModified))
      ? resolveByteRange(rangeHeader, stat.size)
      : ({ kind: "absent" } as const);
  const baseHeaders = {
    ...(inlinePage ? hostedDocumentPolicy(delivery, entry.contentType) : {}),
    "Content-Type": entry.contentType,
    "Content-Disposition": `${entry.disposition}; filename="${entry.filename}"`,
    "Cache-Control": "no-cache, no-store",
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Last-Modified": lastModified,
  };
  if (range.kind === "unsatisfiable") {
    res.writeHead(416, { ...baseHeaders, "Content-Range": unsatisfiedContentRange(stat.size) });
    res.end();
    return;
  }
  const start = range.kind === "range" ? range.start : 0;
  const end = range.kind === "range" ? range.end : stat.size - 1;
  const length = stat.size === 0 ? 0 : end - start + 1;
  res.writeHead(range.kind === "range" ? 206 : 200, {
    ...baseHeaders,
    "Content-Length": length,
    ...(range.kind === "range" ? { "Content-Range": satisfiedContentRange(start, end, stat.size) } : {}),
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  try {
    entry.onRequested?.();
  } catch (error) {
    log.warn(`serve_file: requested callback failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (length === 0) {
    res.end();
    noteServedRange(entry, 0, 0, 0);
    return;
  }

  const stream = entry.segments
    ? Readable.from(compositeBytes(entry.segments, start, end))
    : fsSync.createReadStream(entry.filePath, { start, end });
  let failed = false;
  // A read error after headers are sent can only be signalled by destroying the
  // response; the client sees a truncated body, which is the honest outcome.
  stream.on("error", () => {
    failed = true;
    res.destroy();
  });
  res.on?.("finish", () => {
    if (!failed) {
      noteServedRange(entry, start, end + 1, stat.size);
    }
  });
  // A client that goes away mid-download stops the read, rather than leaving
  // the file (or a composite's pieces) open behind a paused stream.
  res.on?.("close", () => {
    if (!stream.destroyed) {
      stream.destroy();
    }
  });
  stream.pipe(res);
}

/** The strong validator: the caller's (a SHA-256) or the file's identity, which any rewrite changes. */
function servedFileEtag(entry: ServedFile, stat: { size: number; mtimeMs: number; ino: number }): string {
  if (entry.etag) {
    return `"${entry.etag}"`;
  }
  return `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}-${stat.ino.toString(16)}"`;
}

/** RFC 9110 13.1.5: an entity tag matches only strongly; a date only when it is the file's own. */
function ifRangeMatches(ifRange: string, etag: string, lastModified: string): boolean {
  const value = ifRange.trim();
  if (value.startsWith("W/")) {
    return false;
  }
  if (value.startsWith('"')) {
    return value === etag;
  }
  return value === lastModified;
}

/**
 * Record a range sent in full, and fire `onServedInFull` once the ranges cover
 * the file. A resumed download arrives as two or more ranges, so coverage is
 * the union, not the last response.
 */
function noteServedRange(entry: ServedFile, start: number, endExclusive: number, size: number): void {
  if (entry.servedInFull) {
    return;
  }
  const ranges = [...entry.servedRanges, [start, endExclusive] as [number, number]].toSorted((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [from, to] of ranges) {
    const last = merged.at(-1);
    if (last && from <= last[1]) {
      last[1] = Math.max(last[1], to);
    } else {
      merged.push([from, to]);
    }
  }
  entry.servedRanges = merged;
  const covered = size === 0 || (merged.length === 1 && merged[0][0] === 0 && merged[0][1] >= size);
  if (covered) {
    entry.servedInFull = true;
    try {
      entry.onServedInFull?.();
    } catch (error) {
      log.warn(`serve_file: served-in-full callback failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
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
        "serve: make an existing file accessible via URL. write_and_serve: decode base64 content and serve it. list: show the files you are serving. remove: stop serving one of your files.",
    },
    path: {
      type: "string",
      description:
        "Absolute path to a file in a workspace you can read (for 'serve' action). Files outside your workspaces, and the gateway's own config and credential stores, are refused.",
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
      description:
        "Display filename for the served file. Must be a plain file name such as 'preview.png', with no folder.",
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

export function createServeFileTool(context: WorkspaceCallerContext = {}) {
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
            let entry: ServedFile;
            try {
              entry = await serveAgentFile(filePath, context, {
                contentType: params.contentType as string | undefined,
                filename: params.filename as string | undefined,
                ttlMinutes: params.ttlMinutes as number | undefined,
              });
            } catch (error) {
              if (error instanceof ServeFileRefusal) {
                return fail(error.code, error.message);
              }
              throw error;
            }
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
              servedFor: `agent ${context.agentId ?? "unknown"}`,
              ownerAgentId: context.agentId,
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
            const files = listAgentServedFiles(context.agentId);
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
            const removed = removeAgentServedFile(context.agentId, token);
            return ok({ removed });
          }

          default:
            return fail("unknown_action", `Unknown action: ${action}`);
        }
      } catch (err: any) {
        if (err instanceof ServeFileRefusal) {
          return fail(err.code, err.message);
        }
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
