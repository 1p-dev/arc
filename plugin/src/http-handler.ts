import { createReadStream, readFileSync } from "fs";
import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from "fs/promises";
import type { IncomingMessage, ServerResponse } from "http";
import * as path from "path";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "crypto";
import { resolveManagedEasyTmpDir } from "openclaw/plugin-sdk/infra-runtime";
import { workspaceGet } from "./tools/workspace-manager.js";
import { getStateDir } from "openclaw/plugin-sdk/easy-paths";
import { getConfigPath, statePath } from "openclaw/plugin-sdk/easy-paths";
import {
  listVoiceCredentials,
  removeVoiceCredential,
  resolveVoiceCredentials,
} from "./voice-credentials.js";
import { linkVoiceCredentialRef } from "./tools/voice-credential-save.js";
import {
  endVoiceSession,
  getVoiceSession,
  recordVoiceCallEnded,
  primeVoiceCall,
  startVoiceSession,
} from "./voice-sessions.js";
import { setAgentVoiceConfig, getVoiceBotPublicUrl } from "./voice-config.js";
import { writeWorkspaceFileFromLocalPath } from "./workspace.js";
import { isPowerPointPath, renderPowerPointPreviewPdf } from "./pptx-preview.js";
import { ttlForAgent, vaultInvalidate, vaultStore } from "./vault.js";
import {
  InvalidCredentialNameError,
  saveAgentImportedVaultCredential,
  saveUserPromptVaultCredential,
} from "./user-prompt-vault.js";
import { createOcVaultManageTool } from "./tools/oc-vault-manage.js";
import { resolveDefaultAgentId, type VaultToolContext } from "./vault-access.js";
import { readSiteSettings } from "./site-settings.js";
import { readBrandingIndex } from "./branding/materialise.js";
import {
  buildWorkspaceFileEtag,
  WORKSPACE_FILE_CACHE_CONTROL,
} from "./workspace-file-cache.js";
import { issueDeviceBootstrapToken } from "openclaw/plugin-sdk/device-bootstrap";
import {
  getVaultService,
  type VaultAuthorizationContext,
  type VaultItemMetadata,
  type VaultStoredItem,
} from "openclaw/plugin-sdk/vault";
import {
  VAULT_CAPTURE_MAX_BYTES,
  type VaultCaptureBinding,
  type VaultCaptureIntent,
  vaultAgentImportStore,
  vaultCaptureStore,
} from "./vault-capture.js";
import { vaultCorsHeaders, vaultRequestOrigin } from "./vault-cors.js";
import { isDirectLoopbackVaultImport } from "./vault-import-http.js";

const { join, extname, resolve, sep, basename } = path;

const DIST = resolve(__dirname, "../../ui/dist");
const PREFIX = "/__jobs__";
const WORKSPACE_FILE_PATH = "/__jobs__/workspace-file";
const MEDIA_FILE_PATH = "/__jobs__/media-file";
const WORKSPACE_UPLOAD_BASE_PATH = "/__jobs__/workspace-upload";
const VOICE_SESSION_BASE_PATH = "/__jobs__/voice-session";
const VOICE_CREDENTIAL_BASE_PATH = "/__jobs__/voice-credential";
const VAULT_BASE_PATH = "/__jobs__/vault";
const DEVICE_BOOTSTRAP_BASE_PATH = "/__jobs__/device-bootstrap";
const SIGNED_URL_WINDOW_SECONDS = 7 * 24 * 60 * 60;
const SIGNED_URL_MAX_FUTURE_SECONDS = SIGNED_URL_WINDOW_SECONDS * 2 + 300;
const UPLOAD_TMP_DIR = resolve(resolveManagedEasyTmpDir(), "workspace-uploads");
const UPLOAD_STALE_MS = 24 * 60 * 60 * 1000;
const UPLOAD_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_UPLOAD_FILE_SIZE = 1_000_000_000;
const MAX_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
const VAULT_IMPORT_CAPABILITY_HEADER = "x-easy-vault-import-capability";
const VAULT_IMPORT_RUNTIME_HEADER = "x-easy-vault-runtime-identity";

// Backup-import upload allowlists. importId is an exportId-shaped token; the
// filenames are exactly what plugin/src/backup/export.ts produces. Anything
// else (path separators, traversal, unexpected extensions) is rejected so an
// authenticated client cannot write outside the import staging directory.
const BACKUP_IMPORT_ID_RE = /^[0-9a-z]{1,64}$/i;
const BACKUP_PART_FILE_RE = /^export-[0-9a-z]+-part-\d{3,}\.zip$/i;
const BACKUP_SIDECAR_FILE_RE = /^export-[0-9a-z]+\.master-manifest\.json$/i;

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
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
};

// Cache the token discovered from openclaw.json so we don't hit the disk on
// every HTTP request. `null` = checked and absent; `undefined` = not yet
// checked. Cleared lazily — restart the gateway after rotating the file.
let cachedConfigToken: string | null | undefined;

function readGatewayTokenFromConfig(): string | undefined {
  if (cachedConfigToken !== undefined) return cachedConfigToken ?? undefined;
  try {
    const configPath = getConfigPath();
    const parsed = JSON.parse(readFileSync(configPath, "utf-8")) as {
      gateway?: { auth?: { token?: unknown } };
    };
    const token = parsed?.gateway?.auth?.token;
    cachedConfigToken = typeof token === "string" && token.trim() ? token.trim() : null;
  } catch {
    cachedConfigToken = null;
  }
  return cachedConfigToken ?? undefined;
}

function getGatewayToken(): string | undefined {
  // Env vars win when present so production deployments stay deterministic;
  // local dev falls back to gateway.auth.token in openclaw.json
  // so the supervisor's `pnpm gateway:dev` (which doesn't export the token
  // env var) can still serve /__jobs__/* uploads without manual env setup.
  return (
    process.env.OPENCLAW_GATEWAY_TOKEN?.trim() ||
    process.env.CLAWDBOT_GATEWAY_TOKEN?.trim() ||
    readGatewayTokenFromConfig() ||
    undefined
  );
}

function getVoiceGatewayId(): string | undefined {
  // Mirror getGatewayToken() — env wins, but fall back to the same
  // openclaw.json config the voice tunnel now reads.
  const token = getGatewayToken();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { hasVoiceBotUrl } = require("./voice-config.js") as typeof import("./voice-config.js");
  if (!token || !hasVoiceBotUrl()) return undefined;
  const { createHash } = require("crypto");
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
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

// Resolve a device's current operator token from the gateway's paired-devices
// store, so signed media URLs can be verified with the PER-DEVICE token instead
// of the shared master token (which is no longer handed to browsers). Cached
// briefly to avoid a disk read per file request; revoked tokens are skipped (so
// a revoked device's previously-signed URLs stop resolving).
let cachedDeviceTokens: { at: number; map: Record<string, string> } | null = null;
function loadDeviceTokenMap(): Record<string, string> {
  const now = Date.now();
  if (!cachedDeviceTokens || now - cachedDeviceTokens.at > 5000) {
    const map: Record<string, string> = {};
    try {
      const pairedPath = join(getStateDir(), "devices", "paired.json");
      const parsed = JSON.parse(readFileSync(pairedPath, "utf-8")) as Record<
        string,
        { tokens?: { operator?: { token?: unknown; revokedAtMs?: unknown } } }
      >;
      for (const [id, d] of Object.entries(parsed)) {
        const tok = d?.tokens?.operator;
        if (typeof tok?.token === "string" && tok.token && !tok.revokedAtMs) {
          map[id] = tok.token;
        }
      }
    } catch {
      // no paired devices / unreadable -- empty map
    }
    cachedDeviceTokens = { at: now, map };
  }
  return cachedDeviceTokens.map;
}

function getDeviceToken(deviceId: string): string | undefined {
  if (!deviceId) return undefined;
  return loadDeviceTokenMap()[deviceId];
}

// True if `bearer` matches any non-revoked per-device operator token. Browsers
// authenticate the file/upload endpoints (/__jobs__/workspace-file, media-file,
// workspace-upload) with their per-device token now that the shared master
// token is no longer handed out. Unlike the signed-URL path, a Bearer header
// carries no deviceId, so we compare against every known device token
// (timing-safe). A revoked token is dropped from the map, so it stops working.
function bearerIsValidDeviceToken(bearer: string): boolean {
  if (!bearer) return false;
  for (const tok of Object.values(loadDeviceTokenMap())) {
    if (timingSafeCompare(tok, bearer)) return true;
  }
  return false;
}

/**
 * Accepts two forms of auth:
 *   1. Authorization: Bearer <rawToken>  (existing behaviour, kept for server-side callers)
 *   2. ?expires=<unix>&sig=<hmac> where
 *      hmac = HMAC-SHA256(rawToken, "<expires>:<workspaceId>:<path>")
 *      The URL remains stable within a multi-day bucket. Mutable workspace
 *      responses require ETag revalidation before browser reuse.
 *
 * Legacy `?token=` URLs are still accepted during rollout.
 */
function checkAuth(req: any, url: URL, opts?: { allowDeviceToken?: boolean }): boolean {
  const secret = getGatewayToken();
  if (!secret) return false;

  // 1. Bearer header: the shared master token (trusted server-side callers).
  //    When `allowDeviceToken` is set (browser file/upload endpoints), also
  //    accept any non-revoked per-device operator token -- browsers no longer
  //    hold the shared token. Left off for shared-token-only endpoints such as
  //    device-bootstrap/issue, which must stay shared-token-only.
  const authHeader: string | undefined = req.headers?.["authorization"];
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
  if (bearer) {
    if (timingSafeCompare(secret, bearer)) return true;
    if (opts?.allowDeviceToken && bearerIsValidDeviceToken(bearer)) return true;
  }

  // 2. Stable HMAC query params
  const sig = url.searchParams.get("sig");
  const expiresRaw = url.searchParams.get("expires");
  if (sig && expiresRaw) {
    const expires = Number.parseInt(expiresRaw, 10);
    if (!Number.isNaN(expires)) {
      const workspaceId = url.searchParams.get("workspaceId") ?? "";
      const filePath = url.searchParams.get("path") ?? "";
      const now = Math.floor(Date.now() / 1000);
      const notExpired = expires >= now;
      const futureBounded = expires <= now + SIGNED_URL_MAX_FUTURE_SECONDS;
      if (notExpired && futureBounded) {
        const message = `${expires}:${workspaceId}:${filePath}`;
        // Per-device signature: the browser signs with its device token and
        // includes deviceId so we can resolve the matching key (the shared
        // master token is no longer in the browser).
        const deviceId = url.searchParams.get("deviceId");
        const deviceToken = deviceId ? getDeviceToken(deviceId) : undefined;
        if (deviceToken && timingSafeCompare(hmacHex(deviceToken, message), sig)) return true;
        // Shared-token signature: server-side callers + backward compatibility.
        if (timingSafeCompare(hmacHex(secret, message), sig)) return true;
      }
    }
  }

  // 3. Legacy HMAC query-param token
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

function buildContentDisposition(fileName: string, kind: "inline" | "attachment"): string {
  const asciiName = fileName.replace(/["\\\r\n]/g, "_");
  const encodedName = encodeURIComponent(fileName);
  return `${kind}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`;
}

function workspaceFileMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return WORKSPACE_MIME[ext] ?? "application/octet-stream";
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function sendIndexHtml(res: any, indexPath: string): Promise<void> {
  let html = await readFile(indexPath, "utf8");
  try {
    const settings = await readSiteSettings(getStateDir());
    const brandingIndex = await readBrandingIndex(getStateDir());
    const version = encodeURIComponent(String(settings.updatedAt ?? 0));
    const title = escapeHtml(settings.siteName);
    const description = escapeHtml(settings.siteDescription);
    const fullDescription = escapeHtml(`${settings.siteName} -- ${settings.siteDescription}`);
    const hasIcon =
      Boolean(settings.siteIconDataUrl) && (brandingIndex ? brandingIndex.hasIconAssets : true);
    const icon = `/__branding__/${hasIcon ? "favicon.png" : "favicon.svg"}?v=${version}`;
    const iconType = hasIcon ? "image/png" : "image/svg+xml";
    const manifest = `/__branding__/manifest.webmanifest?v=${version}`;
    const ogImage = `/__branding__/og.svg?v=${version}`;

    html = html
      .replace(/<title>.*?<\/title>/i, `<title>${title}</title>`)
      .replace(
        /<meta name="description" content="[^"]*"\s*\/?>/i,
        `<meta name="description" content="${fullDescription}" />`,
      )
      .replace(
        /<link rel="manifest" href="[^"]*"\s*\/?>/i,
        `<link rel="manifest" href="${manifest}" />`,
      )
      .replace(
        /<link rel="icon" href="[^"]*" type="[^"]*"\s*\/?>/i,
        `<link rel="icon" href="${icon}" type="${iconType}" />`,
      )
      .replace(
        /<meta name="apple-mobile-web-app-title" content="[^"]*"\s*\/?>/i,
        `<meta name="apple-mobile-web-app-title" content="${title}" />`,
      )
      .replace(
        /<meta property="og:title" content="[^"]*"\s*\/?>/i,
        `<meta property="og:title" content="${title}" />`,
      )
      .replace(
        /<meta property="og:description" content="[^"]*"\s*\/?>/i,
        `<meta property="og:description" content="${description}" />`,
      )
      .replace(
        /<meta property="og:image" content="[^"]*"\s*\/?>/i,
        `<meta property="og:image" content="${ogImage}" />`,
      )
      .replace(
        /<meta name="twitter:title" content="[^"]*"\s*\/?>/i,
        `<meta name="twitter:title" content="${title}" />`,
      )
      .replace(
        /<meta name="twitter:description" content="[^"]*"\s*\/?>/i,
        `<meta name="twitter:description" content="${description}" />`,
      )
      .replace(
        /<meta name="twitter:image" content="[^"]*"\s*\/?>/i,
        `<meta name="twitter:image" content="${ogImage}" />`,
      );
  } catch {
    // Keep serving the app if branding is not available yet.
  }
  res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
  res.end(html);
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Range",
  "Access-Control-Expose-Headers":
    "Content-Range, Accept-Ranges, Content-Length, ETag, Last-Modified",
  // Signed-URL requests use query-param auth -- no preflight needed.
  // Bearer header requests still trigger preflight; headers above cover both.
};

const UPLOAD_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

type WorkspaceUploadResult = Awaited<ReturnType<typeof writeWorkspaceFileFromLocalPath>>;

interface WorkspaceUploadCompletionReceipt {
  completedAt: string;
  result: WorkspaceUploadResult;
}

interface UploadSessionMeta {
  uploadId: string;
  workspaceId: string;
  path: string;
  totalBytes: number;
  overwrite: boolean;
  receivedBytes: number;
  createdAt: string;
  updatedAt: string;
  /** Upload target. Defaults to "workspace" for backwards compatibility. */
  kind?: "workspace" | "backup-import";
  /** For kind="backup-import": the import session this part belongs to. */
  importId?: string;
  /** Durable receipt retained after a workspace upload has been committed. */
  completed?: WorkspaceUploadCompletionReceipt;
}

function json(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers?: Record<string, string>,
) {
  res.writeHead(status, {
    ...UPLOAD_CORS_HEADERS,
    "Content-Type": "application/json",
    ...(headers ?? {}),
  });
  res.end(JSON.stringify(payload));
}

function isValidUploadId(uploadId: string): boolean {
  return UPLOAD_ID_RE.test(uploadId);
}

function uploadSessionPath(uploadId: string, extension: ".json" | ".part"): string {
  if (!isValidUploadId(uploadId)) throw new Error("invalid_upload_id");
  const candidate = resolve(UPLOAD_TMP_DIR, `${uploadId}${extension}`);
  const relative = path.relative(UPLOAD_TMP_DIR, candidate);
  if (!relative || path.isAbsolute(relative) || relative.startsWith(`..${sep}`)) {
    throw new Error("invalid_upload_id");
  }
  return candidate;
}

function uploadMetaPath(uploadId: string): string {
  return uploadSessionPath(uploadId, ".json");
}

function uploadDataPath(uploadId: string): string {
  return uploadSessionPath(uploadId, ".part");
}

async function cleanupStaleUploadSessions(): Promise<void> {
  await mkdir(UPLOAD_TMP_DIR, { recursive: true });
  const now = Date.now();
  const entries = await readdir(UPLOAD_TMP_DIR).catch(() => []);
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.endsWith(".json")) return;
      const uploadId = entry.slice(0, -5);
      if (!isValidUploadId(uploadId)) return;
      await withUploadSessionLock(uploadId, async () => {
        const meta = await readUploadMeta(uploadId);
        if (!meta) {
          await removeUploadSession(uploadId);
          return;
        }
        const updatedAt = new Date(meta.updatedAt).getTime();
        if (Number.isNaN(updatedAt) || now - updatedAt > UPLOAD_STALE_MS) {
          await removeUploadSession(uploadId);
        }
      });
    }),
  );
}

async function readUploadMeta(uploadId: string): Promise<UploadSessionMeta | null> {
  try {
    const raw = await readFile(uploadMetaPath(uploadId), "utf8");
    return JSON.parse(raw) as UploadSessionMeta;
  } catch {
    return null;
  }
}

async function writeUploadMeta(meta: UploadSessionMeta): Promise<void> {
  await mkdir(UPLOAD_TMP_DIR, { recursive: true });
  const target = uploadMetaPath(meta.uploadId);
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, JSON.stringify(meta), "utf8");
  try {
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function removeUploadSession(uploadId: string): Promise<void> {
  await Promise.allSettled([
    rm(uploadMetaPath(uploadId), { force: true }),
    rm(uploadDataPath(uploadId), { force: true }),
  ]);
}

const uploadSessionLocks = new Map<string, Promise<void>>();

async function withUploadSessionLock<T>(
  uploadId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = uploadSessionLocks.get(uploadId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  uploadSessionLocks.set(uploadId, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (uploadSessionLocks.get(uploadId) === current) uploadSessionLocks.delete(uploadId);
  }
}

async function reconcileUploadData(meta: UploadSessionMeta): Promise<void> {
  if (meta.kind !== "backup-import" && meta.completed) {
    await rm(uploadDataPath(meta.uploadId), { force: true });
    return;
  }
  const dataPath = uploadDataPath(meta.uploadId);
  let dataStat;
  try {
    dataStat = await lstat(dataPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && meta.receivedBytes === 0) {
      await writeFile(dataPath, Buffer.alloc(0), { flag: "wx" });
      return;
    }
    throw error;
  }
  if (!dataStat.isFile() || dataStat.isSymbolicLink()) {
    throw new Error("upload_data_invalid");
  }
  if (dataStat.size < meta.receivedBytes) {
    throw new Error("upload_data_incomplete");
  }
  // The JSON receipt is authoritative. A longer part means the process died
  // after appending bytes but before acknowledging them, so discard that tail.
  if (dataStat.size > meta.receivedBytes) {
    await truncate(dataPath, meta.receivedBytes);
  }
}

async function withExistingUploadSession(
  res: ServerResponse,
  uploadId: string,
  operation: (meta: UploadSessionMeta) => Promise<void>,
): Promise<void> {
  if (!isValidUploadId(uploadId)) {
    json(res, 400, { error: "invalid_request", message: "Invalid uploadId" });
    return;
  }
  await withUploadSessionLock(uploadId, async () => {
    const meta = await readUploadMeta(uploadId);
    if (!meta) {
      json(res, 404, { error: "not_found", message: "Upload session not found" });
      return;
    }
    await operation(meta);
  });
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return await new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        rejectBody(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", rejectBody);
  });
}

async function handleVoiceSession(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, UPLOAD_CORS_HEADERS);
    res.end();
    return;
  }

  if (!checkAuth(req, url)) {
    json(res, 401, { error: "unauthorized", message: "Missing or invalid bearer token" });
    return;
  }

  if (req.method !== "POST") {
    json(res, 405, { error: "method_not_allowed", message: "Use POST" });
    return;
  }

  let payload: any = {};
  try {
    const raw = await readRequestBody(req, 256 * 1024);
    payload = raw.length > 0 ? JSON.parse(raw.toString("utf8")) : {};
  } catch (error) {
    if (error instanceof SyntaxError) {
      json(res, 400, { error: "invalid_json", message: "Invalid JSON body" });
      return;
    }
    json(res, 400, {
      error: "invalid_body",
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  const action = url.pathname.slice(`${VOICE_SESSION_BASE_PATH}/`.length);
  const sessionKey =
    typeof payload?.sessionKey === "string" ? payload.sessionKey : payload?.session_key;
  const callId = typeof payload?.callId === "string" ? payload.callId : payload?.call_id;
  const instanceId =
    typeof payload?.instanceId === "string" ? payload.instanceId : payload?.instance_id;

  try {
    if (action === "start") {
      // Reconnects of a live call (start against a registered sessionKey)
      // skip the call-started entry, same as the gateway RPC path.
      const preexistingCall = sessionKey ? getVoiceSession({ sessionKey }) : undefined;
      const sessionInput = {
        agentId: payload?.agentId ?? payload?.agent_id,
        callId,
        instanceId,
        sessionKey,
        transport: payload?.transport,
        sttProvider: payload?.sttProvider ?? payload?.stt_provider,
        sttModel: payload?.sttModel ?? payload?.stt_model,
        sttLanguage: payload?.sttLanguage ?? payload?.stt_language,
        sttCredentialId: payload?.sttCredentialId ?? payload?.stt_credential_id,
        ttsProvider: payload?.ttsProvider ?? payload?.tts_provider,
        ttsModel: payload?.ttsModel ?? payload?.tts_model,
        ttsVoiceId:
          payload?.ttsVoiceId ?? payload?.tts_voice_id ?? payload?.voiceId ?? payload?.voice_id,
        ttsInstructions: payload?.ttsInstructions ?? payload?.tts_instructions,
        ttsSpeed:
          payload?.ttsSpeed != null
            ? Number(payload.ttsSpeed)
            : payload?.tts_speed != null
              ? Number(payload.tts_speed)
              : undefined,
        ttsCredentialId: payload?.ttsCredentialId ?? payload?.tts_credential_id,
        metadata:
          payload?.metadata &&
          typeof payload.metadata === "object" &&
          !Array.isArray(payload.metadata)
            ? payload.metadata
            : undefined,
      };
      // Validate and resolve credentials before registering the call. The HTTP
      // compatibility route must not leave an active voice marker behind when
      // the selected provider has no usable key.
      const runtime = await resolveVoiceCredentials({
        stateDir: getStateDir(),
        sttProvider: sessionInput.sttProvider ?? preexistingCall?.sttProvider,
        ttsProvider: sessionInput.ttsProvider ?? preexistingCall?.ttsProvider,
        sttCredentialId: sessionInput.sttCredentialId ?? preexistingCall?.sttCredentialId,
        ttsCredentialId: sessionInput.ttsCredentialId ?? preexistingCall?.ttsCredentialId,
      });
      const session = startVoiceSession({
        ...sessionInput,
        sttCredentialId: runtime.sttCredentialId,
        ttsCredentialId: runtime.ttsCredentialId,
      });
      if (!preexistingCall) {
        try {
          await primeVoiceCall(session);
        } catch (error) {
          endVoiceSession({
            sessionKey: session.sessionKey,
            callId: session.callId,
            instanceId: session.instanceId,
          });
          throw error;
        }
      }
      json(res, 200, {
        ok: true,
        session,
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
        gatewayId: getVoiceGatewayId(),
        voiceBotUrl: getVoiceBotPublicUrl(),
      });
      return;
    }

    if (action === "get") {
      if (!sessionKey && !callId) {
        json(res, 400, {
          error: "voice_session_missing_locator",
          message: "Provide sessionKey or callId.",
        });
        return;
      }
      const session = getVoiceSession({ sessionKey, callId, instanceId });
      if (!session) {
        json(res, 404, { error: "voice_session_not_found", message: "Voice session not found." });
        return;
      }
      json(res, 200, {
        ok: true,
        session,
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
      });
      return;
    }

    if (action === "end") {
      if (!sessionKey && !callId) {
        json(res, 400, {
          error: "voice_session_missing_locator",
          message: "Provide sessionKey or callId.",
        });
        return;
      }
      const session = endVoiceSession({ sessionKey, callId, instanceId });
      if (!session) {
        json(res, 404, { error: "voice_session_not_found", message: "Voice session not found." });
        return;
      }
      recordVoiceCallEnded(session);
      json(res, 200, {
        ok: true,
        session,
        sessionKey: session.sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
      });
      return;
    }

    if (action === "update-config") {
      const agentId = payload?.agentId ?? payload?.agent_id;
      if (!agentId) {
        json(res, 400, { error: "missing_agent_id", message: "agentId is required." });
        return;
      }
      const patch: Record<string, unknown> = {};
      if (payload?.ttsSpeed != null) patch.ttsSpeed = Number(payload.ttsSpeed);
      if (payload?.ttsVoiceId != null) patch.ttsVoiceId = String(payload.ttsVoiceId);
      if (payload?.ttsModel != null) patch.ttsModel = String(payload.ttsModel);
      if (payload?.ttsInstructions != null) patch.ttsInstructions = String(payload.ttsInstructions);
      const updated = setAgentVoiceConfig(agentId, patch as any);
      json(res, 200, { ok: true, config: updated });
      return;
    }

    json(res, 404, { error: "not_found", message: "Unknown voice session endpoint." });
  } catch (error) {
    json(res, 500, {
      error: "voice_session_error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleVoiceCredential(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, UPLOAD_CORS_HEADERS);
    res.end();
    return;
  }

  if (!checkAuth(req, url)) {
    json(res, 401, { error: "unauthorized", message: "Missing or invalid bearer token" });
    return;
  }

  if (req.method !== "POST") {
    json(res, 405, { error: "method_not_allowed", message: "Use POST" });
    return;
  }

  let payload: any = {};
  try {
    const raw = await readRequestBody(req, 256 * 1024);
    payload = raw.length > 0 ? JSON.parse(raw.toString("utf8")) : {};
  } catch (error) {
    if (error instanceof SyntaxError) {
      json(res, 400, { error: "invalid_json", message: "Invalid JSON body" });
      return;
    }
    json(res, 400, {
      error: "invalid_body",
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  const action = url.pathname.slice(`${VOICE_CREDENTIAL_BASE_PATH}/`.length);

  try {
    if (action === "upsert") {
      if (
        payload?.apiKey !== undefined ||
        payload?.api_key !== undefined ||
        payload?.token !== undefined ||
        payload?.key !== undefined ||
        payload?.secret !== undefined
      ) {
        json(res, 400, {
          error: "raw_credential_rejected",
          message: "Raw voice credentials are forbidden. Use credentialRef from secure browser capture.",
        });
        return;
      }
      const result = await linkVoiceCredentialRef({
        provider: payload?.provider,
        credentialRef: payload?.credentialRef ?? payload?.credential_ref,
        projectId: payload?.projectId ?? payload?.project_id,
      }, {
        stateDir: getStateDir(),
      });
      json(res, 200, { ok: true, ...result });
      return;
    }

    if (action === "list") {
      json(res, 200, {
        ok: true,
        credentials: listVoiceCredentials(getStateDir()),
      });
      return;
    }

    if (action === "remove") {
      const removed = await removeVoiceCredential(
        getStateDir(),
        payload?.credentialId ?? payload?.credential_id,
        undefined,
        payload?.projectId ?? payload?.project_id,
      );
      if (!removed) {
        json(res, 404, {
          error: "voice_credential_not_found",
          message: "Voice credential not found.",
        });
        return;
      }
      json(res, 200, { ok: true, removed: true });
      return;
    }

    json(res, 404, { error: "not_found", message: "Unknown voice credential endpoint." });
  } catch (error) {
    json(res, 500, {
      error: "voice_credential_error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 64 * 1024,
): Promise<Record<string, unknown>> {
  const body = await readRequestBody(req, maxBytes);
  if (body.length === 0) return {};
  return JSON.parse(body.toString("utf8")) as Record<string, unknown>;
}

async function ensureWorkspaceUploadTarget(
  workspaceId: string,
  relativePath: string,
  overwrite: boolean,
): Promise<void> {
  const workspace = await workspaceGet(workspaceId).catch(() => null);
  if (!workspace?.localPath) {
    throw new Error("workspace_not_found");
  }

  const normalised = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const workspaceBase = resolve(workspace.localPath);
  const abs = resolve(workspaceBase, normalised);
  const rootPrefix = `${workspaceBase}${sep}`;
  if (abs !== workspaceBase && !abs.startsWith(rootPrefix)) {
    throw new Error("forbidden");
  }

  if (!overwrite) {
    try {
      await stat(abs);
      throw new Error("workspace_file_exists");
    } catch (error) {
      if (error instanceof Error && error.message === "workspace_file_exists") throw error;
    }
  }
}

async function handleWorkspaceFile(req: any, res: any, url: URL): Promise<void> {
  // Handle CORS preflight (triggered by the Authorization header).
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (!checkAuth(req, url, { allowDeviceToken: true })) {
    res.writeHead(401, {
      ...CORS_HEADERS,
      "Content-Type": "text/plain",
      "WWW-Authenticate": "Bearer",
    });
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

  let fileStat: Awaited<ReturnType<typeof stat>>;
  try {
    fileStat = await stat(abs);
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

  const wantsPowerPointPreview = url.searchParams.get("preview") === "pdf";
  let responsePath = abs;
  let mime = workspaceFileMime(abs);
  let fileSize = fileStat.size;
  if (wantsPowerPointPreview) {
    if (!isPowerPointPath(abs)) {
      res.writeHead(400, { ...CORS_HEADERS, "Content-Type": "text/plain" });
      res.end("PDF preview is only available for PowerPoint files");
      return;
    }
    try {
      responsePath = await renderPowerPointPreviewPdf(abs);
      const previewStat = await stat(responsePath);
      mime = "application/pdf";
      fileSize = previewStat.size;
    } catch {
      res.writeHead(503, {
        ...CORS_HEADERS,
        "Content-Type": "text/plain",
        "Cache-Control": "no-store",
      });
      res.end("PowerPoint preview is temporarily unavailable");
      return;
    }
  }
  const etag = buildWorkspaceFileEtag(fileSize, fileStat.mtimeMs);
  const lastModified = fileStat.mtime.toUTCString();
  const rangeHeader = req.headers?.["range"] as string | undefined;
  const forceDownload = url.searchParams.get("download") === "1";
  const requestedFileName = url.searchParams.get("filename");
  let downloadName = (requestedFileName && basename(requestedFileName)) || basename(abs);
  if (wantsPowerPointPreview && !forceDownload) {
    // The inline body is the converted PDF, not the deck itself.
    downloadName = `${downloadName.replace(/\.[^.]+$/, "")}.pdf`;
  }
  const commonHeaders = {
    ...CORS_HEADERS,
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": WORKSPACE_FILE_CACHE_CONTROL,
    ETag: etag,
    "Last-Modified": lastModified,
    Vary: "Authorization",
    // Browser-native saves (PDF-viewer download, right-click save-as) use this
    // name; without it they fall back to the URL's last segment, "workspace-file".
    "Content-Disposition": buildContentDisposition(
      downloadName,
      forceDownload ? "attachment" : "inline",
    ),
  };

  if (!rangeHeader) {
    const ifNoneMatch = req.headers?.["if-none-match"] as string | undefined;
    if (ifNoneMatch && timingSafeCompare(ifNoneMatch.trim(), etag)) {
      res.writeHead(304, commonHeaders);
      res.end();
      return;
    }

    const ifModifiedSince = req.headers?.["if-modified-since"] as string | undefined;
    if (ifModifiedSince) {
      const since = new Date(ifModifiedSince);
      if (!Number.isNaN(since.getTime()) && fileStat.mtimeMs <= since.getTime()) {
        res.writeHead(304, commonHeaders);
        res.end();
        return;
      }
    }
  }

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
      ...commonHeaders,
      "Content-Length": chunkSize,
      "Content-Range": `bytes ${start}-${end}/${fileSize}`,
    });
    createReadStream(responsePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      ...commonHeaders,
      "Content-Length": fileSize,
    });
    createReadStream(responsePath).pipe(res);
  }
}

/**
 * Serve files from ~/.openclaw/media/ (generated images, TTS output, etc.).
 * Accepts a `path` query param with the absolute path and validates it lives
 * under the media root.
 */
async function handleMediaFile(req: any, res: any, url: URL): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (!checkAuth(req, url, { allowDeviceToken: true })) {
    res.writeHead(401, {
      ...CORS_HEADERS,
      "Content-Type": "text/plain",
      "WWW-Authenticate": "Bearer",
    });
    res.end("Unauthorized");
    return;
  }

  const filePath = url.searchParams.get("path");
  if (!filePath) {
    res.writeHead(400, { ...CORS_HEADERS, "Content-Type": "text/plain" });
    res.end("Missing path");
    return;
  }

  // Security: only allow files under ~/.openclaw/media/
  const mediaRoot = resolve(statePath("media"));
  const abs = resolve(filePath);
  const rootPrefix = `${mediaRoot}${sep}`;
  if (!abs.startsWith(rootPrefix)) {
    res.writeHead(403, { ...CORS_HEADERS, "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }

  let fileStat: Awaited<ReturnType<typeof stat>>;
  try {
    fileStat = await stat(abs);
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
  const fileSize = fileStat.size;
  res.writeHead(200, {
    ...CORS_HEADERS,
    "Content-Type": mime,
    "Content-Length": fileSize,
    // Names browser-native saves; media URLs otherwise save as "media-file".
    "Content-Disposition": buildContentDisposition(basename(abs), "inline"),
    "Cache-Control": "private, max-age=86400, immutable",
  });
  createReadStream(abs).pipe(res);
}

async function handleWorkspaceUpload(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, UPLOAD_CORS_HEADERS);
    res.end();
    return;
  }

  if (!checkAuth(req, url, { allowDeviceToken: true })) {
    json(
      res,
      401,
      { error: "unauthorized", message: "Unauthorized" },
      { "WWW-Authenticate": "Bearer" },
    );
    return;
  }

  await cleanupStaleUploadSessions();

  const action =
    url.pathname.slice(WORKSPACE_UPLOAD_BASE_PATH.length).replace(/^\/+/, "") || "start";

  try {
    if (action === "start") {
      if (req.method !== "POST") {
        json(res, 405, { error: "method_not_allowed", message: "Method not allowed" });
        return;
      }
      const body = await readJsonBody(req);
      const totalBytes =
        typeof body.totalBytes === "number" ? body.totalBytes : Number(body.totalBytes);
      const overwrite = body.overwrite === true;

      if (!Number.isFinite(totalBytes) || totalBytes < 0) {
        json(res, 400, { error: "invalid_request", message: "Missing or invalid totalBytes" });
        return;
      }
      if (totalBytes > MAX_UPLOAD_FILE_SIZE) {
        json(res, 413, {
          error: "workspace_upload_too_large",
          message: "workspace_upload_too_large",
        });
        return;
      }

      // Backup-import target: upload zip parts into a staging directory.
      const target = body.target as
        | { type?: string; importId?: string; filename?: string }
        | undefined;
      if (target && target.type === "backup-import") {
        const importId = typeof target.importId === "string" ? target.importId : "";
        const filename = typeof target.filename === "string" ? target.filename : "";
        if (!importId || !filename) {
          json(res, 400, { error: "invalid_request", message: "Missing importId or filename" });
          return;
        }
        // Allowlist both identifiers: they are attacker-controlled and feed
        // filesystem paths (importStagingDir(importId) and the staged part
        // file). Only accept the exact shapes the exporter produces and reject
        // anything with path separators or traversal.
        const safeName = basename(filename);
        if (
          !BACKUP_IMPORT_ID_RE.test(importId) ||
          safeName !== filename ||
          !(BACKUP_PART_FILE_RE.test(safeName) || BACKUP_SIDECAR_FILE_RE.test(safeName))
        ) {
          json(res, 400, { error: "invalid_request", message: "Invalid backup import target" });
          return;
        }
        const uploadId = randomUUID();
        const nowIso = new Date().toISOString();
        const meta: UploadSessionMeta = {
          uploadId,
          workspaceId: "",
          path: safeName,
          totalBytes,
          overwrite: true,
          receivedBytes: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
          kind: "backup-import",
          importId,
        };
        await writeUploadMeta(meta);
        await writeFile(uploadDataPath(uploadId), Buffer.alloc(0));
        json(res, 200, { uploadId, receivedBytes: 0, totalBytes });
        return;
      }

      // Workspace target (existing behaviour).
      const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
      const relativePath = typeof body.path === "string" ? body.path : "";
      if (!workspaceId || !relativePath) {
        json(res, 400, {
          error: "invalid_request",
          message: "Missing or invalid workspaceId or path",
        });
        return;
      }
      await ensureWorkspaceUploadTarget(workspaceId, relativePath, overwrite);

      const uploadId = randomUUID();
      const nowIso = new Date().toISOString();
      const meta: UploadSessionMeta = {
        uploadId,
        workspaceId,
        path: relativePath,
        totalBytes,
        overwrite,
        receivedBytes: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        kind: "workspace",
      };
      await writeUploadMeta(meta);
      await writeFile(uploadDataPath(uploadId), Buffer.alloc(0));
      json(res, 200, { uploadId, receivedBytes: 0, totalBytes });
      return;
    }

    if (action === "status") {
      if (req.method !== "GET") {
        json(res, 405, { error: "method_not_allowed", message: "Method not allowed" });
        return;
      }
      const uploadId = url.searchParams.get("uploadId") ?? "";
      if (!uploadId) {
        json(res, 400, { error: "invalid_request", message: "Missing uploadId" });
        return;
      }
      await withExistingUploadSession(res, uploadId, async (meta) => {
        await reconcileUploadData(meta);
        const status: Record<string, unknown> = {
          uploadId,
          receivedBytes: meta.receivedBytes,
          totalBytes: meta.totalBytes,
        };
        if (meta.kind !== "backup-import") {
          status.completed = Boolean(meta.completed);
          if (meta.completed) status.size = meta.completed.result.size;
        }
        json(res, 200, status);
      });
      return;
    }

    if (action === "chunk") {
      if (req.method !== "PUT") {
        json(res, 405, { error: "method_not_allowed", message: "Method not allowed" });
        return;
      }
      const uploadId = url.searchParams.get("uploadId") ?? "";
      const offset = Number(url.searchParams.get("offset") ?? "");
      if (!uploadId || !Number.isFinite(offset) || offset < 0) {
        json(res, 400, { error: "invalid_request", message: "Missing uploadId or invalid offset" });
        return;
      }
      await withExistingUploadSession(res, uploadId, async (meta) => {
        if (meta.kind !== "backup-import" && meta.completed) {
          json(res, 409, {
            error: "upload_completed",
            message: "Upload is already complete",
            receivedBytes: meta.receivedBytes,
            totalBytes: meta.totalBytes,
            completed: true,
            size: meta.completed.result.size,
          });
          return;
        }
        await reconcileUploadData(meta);
        if (offset !== meta.receivedBytes) {
          json(res, 409, {
            error: "offset_mismatch",
            message: "Offset mismatch",
            receivedBytes: meta.receivedBytes,
            totalBytes: meta.totalBytes,
          });
          return;
        }

        const chunk = await readRequestBody(req, MAX_UPLOAD_CHUNK_BYTES);
        if (meta.receivedBytes + chunk.length > meta.totalBytes) {
          json(res, 400, { error: "invalid_request", message: "Chunk exceeds declared upload size" });
          return;
        }

        await appendFile(uploadDataPath(uploadId), chunk);
        meta.receivedBytes += chunk.length;
        meta.updatedAt = new Date().toISOString();
        await writeUploadMeta(meta);
        json(res, 200, {
          uploadId,
          receivedBytes: meta.receivedBytes,
          totalBytes: meta.totalBytes,
          done: meta.receivedBytes === meta.totalBytes,
        });
      });
      return;
    }

    if (action === "complete") {
      if (req.method !== "POST") {
        json(res, 405, { error: "method_not_allowed", message: "Method not allowed" });
        return;
      }
      const body = await readJsonBody(req);
      const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
      if (!uploadId) {
        json(res, 400, { error: "invalid_request", message: "Missing uploadId" });
        return;
      }

      await withExistingUploadSession(res, uploadId, async (meta) => {
        if (meta.kind !== "backup-import" && meta.completed) {
          await rm(uploadDataPath(uploadId), { force: true });
          json(res, 200, meta.completed.result);
          return;
        }
        await reconcileUploadData(meta);
        if (meta.receivedBytes !== meta.totalBytes) {
          json(res, 409, {
            error: "upload_incomplete",
            message: "Upload is incomplete",
            receivedBytes: meta.receivedBytes,
            totalBytes: meta.totalBytes,
          });
          return;
        }

        if (meta.kind === "backup-import") {
          if (!meta.importId) {
            await removeUploadSession(uploadId);
            json(res, 400, {
              error: "invalid_request",
              message: "Missing importId on upload session",
            });
            return;
          }
          const { importStagingDir, onPartUploaded } = await import("./backup/import.js");
          const stagingDir = importStagingDir(meta.importId);
          // Backstop the /start allowlist: re-derive the basename and confirm the
          // resolved destination stays inside the staging dir before writing.
          const safeName = basename(meta.path);
          const destPath = resolve(stagingDir, safeName);
          const rootPrefix = `${resolve(stagingDir)}${sep}`;
          if (destPath !== resolve(stagingDir) && !destPath.startsWith(rootPrefix)) {
            await removeUploadSession(uploadId);
            json(res, 400, { error: "invalid_request", message: "Invalid backup part path" });
            return;
          }
          const { copyFile } = await import("node:fs/promises");
          await copyFile(uploadDataPath(uploadId), destPath);
          await removeUploadSession(uploadId);
          // onPartUploaded counts staged parts idempotently and promotes the
          // import to "staged" once all parts have arrived; await it so the 200
          // reflects the final state and a manifest-read failure surfaces.
          try {
            await onPartUploaded(meta.importId, destPath, safeName);
          } catch (err) {
            json(res, 500, {
              error: "import_part_failed",
              message: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          json(res, 200, { ok: true, importId: meta.importId, filename: safeName });
          return;
        }

        const workspace = await workspaceGet(meta.workspaceId).catch(() => null);
        if (!workspace?.localPath) {
          await removeUploadSession(uploadId);
          json(res, 404, { error: "not_found", message: "Workspace not found" });
          return;
        }

        const ref = { provider: "local" as const, uri: workspace.localPath };
        const result = await writeWorkspaceFileFromLocalPath(
          ref,
          meta.path,
          uploadDataPath(uploadId),
          meta.overwrite,
        );
        const completedAt = new Date().toISOString();
        meta.completed = { completedAt, result };
        meta.updatedAt = completedAt;
        await writeUploadMeta(meta);
        await rm(uploadDataPath(uploadId), { force: true });
        json(res, 200, result);
      });
      return;
    }

    if (action === "cancel") {
      if (req.method !== "POST") {
        json(res, 405, { error: "method_not_allowed", message: "Method not allowed" });
        return;
      }
      const body = await readJsonBody(req);
      const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
      if (!uploadId) {
        json(res, 400, { error: "invalid_request", message: "Missing uploadId" });
        return;
      }
      if (!isValidUploadId(uploadId)) {
        json(res, 400, { error: "invalid_request", message: "Invalid uploadId" });
        return;
      }
      await withUploadSessionLock(uploadId, async () => {
        await removeUploadSession(uploadId);
        json(res, 200, { cancelled: true });
      });
      return;
    }

    json(res, 404, { error: "not_found", message: "Unknown upload action" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === "body_too_large") {
      json(res, 413, { error: "payload_too_large", message: "Upload chunk too large" });
      return;
    }
    if (message === "workspace_file_exists") {
      json(res, 409, { error: "workspace_file_exists", message });
      return;
    }
    if (message === "workspace_upload_too_large") {
      json(res, 413, { error: "workspace_upload_too_large", message });
      return;
    }
    if (message === "workspace_not_found") {
      json(res, 404, { error: "not_found", message: "Workspace not found" });
      return;
    }
    if (message === "forbidden") {
      json(res, 403, { error: "forbidden", message: "Forbidden" });
      return;
    }
    if (error instanceof SyntaxError) {
      json(res, 400, { error: "invalid_json", message: "Invalid JSON body" });
      return;
    }
    json(res, 500, { error: "workspace_error", message });
  }
}

// ---------------------------------------------------------------------------
// Vault (secret storage) endpoints
// ---------------------------------------------------------------------------

function vaultCaptureBinding(req: IncomingMessage): VaultCaptureBinding | undefined {
  const authHeader = req.headers.authorization;
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
  const origin = vaultRequestOrigin(req.headers);
  if (!bearer || !origin) return undefined;
  return {
    authFingerprint: createHash("sha256").update(bearer, "utf8").digest("base64url"),
    origin,
    remoteAddress: req.socket.remoteAddress,
  };
}

function captureOperatorContext(projectId: string | undefined): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "operator-ui",
    projectId,
    consumer: "vault-capture",
    purpose: "store user-supplied secret material",
    operator: true,
  };
}

function optionalBodyString(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function captureIntentFromBody(body: Record<string, unknown>): VaultCaptureIntent {
  const operation = body.operation;
  const projectId = optionalBodyString(body, "projectId");
  if (operation === "create" || operation === "replace") {
    if (!body.metadata || typeof body.metadata !== "object" || Array.isArray(body.metadata)) {
      throw new Error("Vault capture metadata is required");
    }
    const expiresAt =
      typeof body.expiresAt === "number" && Number.isSafeInteger(body.expiresAt)
        ? body.expiresAt
        : undefined;
    if (operation === "create") {
      return {
        operation,
        projectId,
        metadata: body.metadata as VaultItemMetadata,
        expiresAt,
      };
    }
    return {
      operation,
      projectId,
      itemId: optionalBodyString(body, "itemId") ?? "",
      metadata: body.metadata as VaultItemMetadata,
      expiresAt,
    };
  }
  if (operation === "user-prompt") {
    const persist =
      body.persist && typeof body.persist === "object" && !Array.isArray(body.persist)
        ? (body.persist as Record<string, unknown>)
        : undefined;
    return {
      operation,
      projectId,
      agentId: optionalBodyString(body, "agentId"),
      promptId: optionalBodyString(body, "promptId") ?? "",
      fieldId: optionalBodyString(body, "fieldId") ?? "",
      fieldLabel: optionalBodyString(body, "fieldLabel") ?? "",
      persist: persist
        ? {
            name: optionalBodyString(persist, "name") ?? "",
            title: optionalBodyString(persist, "title"),
            description: optionalBodyString(persist, "description"),
            kind: optionalBodyString(persist, "kind"),
            tags: Array.isArray(persist.tags)
              ? persist.tags.filter((entry): entry is string => typeof entry === "string")
              : undefined,
            aliases: Array.isArray(persist.aliases)
              ? persist.aliases.filter((entry): entry is string => typeof entry === "string")
              : undefined,
          }
        : undefined,
    };
  }
  throw new Error("Vault capture operation is invalid");
}

function captureReceipt(captureId: string, item: VaultStoredItem): Record<string, unknown> {
  return {
    id: captureId,
    ref: { source: "vault", provider: "easy", id: item.id },
    projectId: item.projectId,
    itemVersion: item.currentVersion,
    capturedAt: Date.now(),
    expiresAt: item.expiresAt,
  };
}

function capturePublicItem(item: VaultStoredItem): Record<string, unknown> {
  return {
    ref: { source: "vault", provider: "easy", id: item.id },
    projectId: item.projectId,
    accessMode: item.accessMode,
    creator: item.creator,
    status: item.status,
    currentVersion: item.currentVersion,
    policyEpoch: item.policyEpoch,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    expiresAt: item.expiresAt,
    metadata: item.metadata,
  };
}

async function handleAgentVaultImport(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "PUT" || !isDirectLoopbackVaultImport(req)) {
    json(res, 404, { error: "not_found", message: "Unknown vault action" });
    return;
  }
  const contentType = req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  const capability = req.headers[VAULT_IMPORT_CAPABILITY_HEADER];
  const runtimeIdentity = req.headers[VAULT_IMPORT_RUNTIME_HEADER];
  if (
    contentType !== "application/octet-stream" ||
    typeof capability !== "string" ||
    typeof runtimeIdentity !== "string"
  ) {
    json(res, 400, { error: "import_invalid", message: "Vault import request is invalid" });
    return;
  }

  let material: Buffer | undefined;
  try {
    const capture = vaultAgentImportStore.consume(capability, runtimeIdentity);
    material = await readRequestBody(req, VAULT_CAPTURE_MAX_BYTES);
    if (material.length === 0) throw new Error("Vault import material is empty");
    const saved = await saveAgentImportedVaultCredential({
      ...capture.intent.metadata,
      value: material,
      agentId: capture.intent.context.agentId,
      projectId: capture.intent.context.projectId,
      importedAt: Date.now(),
    });
    json(res, 200, {
      ok: true,
      ref: saved.ref,
      commandRef: `vault:{${saved.ref.id}}`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    json(res, message === "body_too_large" ? 413 : 400, {
      error: message === "body_too_large" ? "import_too_large" : "import_failed",
      message:
        message === "body_too_large"
          ? "Vault import exceeds its size limit"
          : "Vault import could not be stored",
    });
  } finally {
    material?.fill(0);
  }
}

async function ensureCapturedItemProjectAccess(
  service: Awaited<ReturnType<typeof getVaultService>>,
  context: VaultAuthorizationContext,
  itemId: string,
): Promise<void> {
  const item = await service.getManagedItem(context, itemId);
  if (!item.projectId) return;
  const grants = await service.listItemGrants(context, itemId);
  if (
    grants.some(
      (grant) =>
        grant.principalType === "project" &&
        grant.principalId === item.projectId &&
        grant.projectId === item.projectId &&
        grant.actions.includes("discover") &&
        grant.actions.includes("use"),
    )
  ) return;
  await service.grantItem(context, {
    itemId,
    principalType: "project",
    principalId: item.projectId,
    projectId: item.projectId,
    actions: ["discover", "use"],
  });
}

async function handleVault(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const action = url.pathname.slice(VAULT_BASE_PATH.length + 1); // e.g. "store" or "invalidate"
  if (action === "import") {
    await handleAgentVaultImport(req, res);
    return;
  }

  const corsHeaders = vaultCorsHeaders(req.headers);
  if (!corsHeaders) {
    json(res, 403, { error: "origin_denied", message: "Vault requests require a trusted origin" });
    return;
  }
  for (const [name, value] of Object.entries(corsHeaders)) {
    res.setHeader(name, value);
  }
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (!checkAuth(req, url, { allowDeviceToken: true })) {
    json(res, 401, { error: "unauthorized", message: "Missing or invalid operator token" });
    return;
  }

  if (action === "capture/begin" && req.method === "POST") {
    const binding = vaultCaptureBinding(req);
    if (!binding) {
      json(res, 401, { error: "capture_auth_required", message: "Bearer authentication required" });
      return;
    }
    try {
      const intent = captureIntentFromBody(await readJsonBody(req));
      const opened = vaultCaptureStore.begin(intent, binding);
      json(res, 200, {
        captureId: opened.captureId,
        uploadPath: `${VAULT_BASE_PATH}/capture/${encodeURIComponent(opened.nonce)}`,
        expiresAt: opened.expiresAt,
        maxBytes: opened.maxBytes,
      });
    } catch (error) {
      json(res, 400, {
        error: "capture_invalid",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (action.startsWith("capture/") && action !== "capture/begin" && req.method === "PUT") {
    const binding = vaultCaptureBinding(req);
    if (!binding) {
      json(res, 401, { error: "capture_auth_required", message: "Bearer authentication required" });
      return;
    }
    const contentType = req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== "application/octet-stream") {
      json(res, 415, {
        error: "capture_content_type",
        message: "Vault capture requires application/octet-stream",
      });
      return;
    }
    let material: Buffer | undefined;
    try {
      const nonce = decodeURIComponent(action.slice("capture/".length));
      const capture = vaultCaptureStore.consume(nonce, binding);
      material = await readRequestBody(req, VAULT_CAPTURE_MAX_BYTES);
      if (material.length === 0) throw new Error("Vault capture material is empty");
      const service = await getVaultService();
      const context = captureOperatorContext(capture.intent.projectId);
      let item: VaultStoredItem;
      let persisted: Record<string, unknown> | undefined;
      if (capture.intent.operation === "create") {
        item = await service.createItem(context, {
          metadata: capture.intent.metadata,
          material,
          expiresAt: capture.intent.expiresAt,
        });
      } else if (capture.intent.operation === "replace") {
        item = await service.replaceItem(context, capture.intent.itemId, {
          metadata: capture.intent.metadata,
          material,
          expiresAt: capture.intent.expiresAt,
        });
      } else {
        const persistent = capture.intent.persist;
        const saved = await saveUserPromptVaultCredential(
          {
            name: persistent?.name ?? `capture-${capture.captureId}`,
            value: material,
            agentId: capture.intent.agentId,
            projectId: capture.intent.projectId,
            fieldId: capture.intent.fieldId,
            title: persistent?.title ?? capture.intent.fieldLabel,
            description: persistent?.description,
            kind: persistent?.kind ?? "secret-text",
            tags: persistent?.tags,
            aliases: persistent?.aliases,
            // A captured secret never expires on its own. `persist` decides the
            // item's naming and whether the agent gets a durable reference back,
            // but the value is discoverable through vault search either way, so a
            // TTL here retired a credential the user believed they had saved --
            // silently, a day later, mid-session (#316).
          },
          { service, context },
        );
        item = saved.item;
        if (persistent) {
          persisted = { name: saved.name, ref: saved.ref, secretRef: saved.ref };
        }
      }
      if (capture.intent.operation === "create" || capture.intent.operation === "replace") {
        await ensureCapturedItemProjectAccess(service, context, item.id);
      }
      json(res, 200, {
        receipt: captureReceipt(capture.captureId, item),
        item: capturePublicItem(item),
        ...(persisted ? { persisted } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      json(res, message === "body_too_large" ? 413 : 400, {
        error: message === "body_too_large" ? "capture_too_large" : "capture_failed",
        message,
      });
    } finally {
      material?.fill(0);
    }
    return;
  }

  if (action === "admin" && req.method === "POST") {
    const body = await readJsonBody(req);
    const projectId =
      typeof body.projectId === "string" && body.projectId.trim()
        ? body.projectId.trim()
        : undefined;
    const toolBody = { ...body };
    delete toolBody.projectId;
    let config: VaultToolContext["config"];
    try {
      config = JSON.parse(readFileSync(getConfigPath(), "utf8")) as VaultToolContext["config"];
    } catch {
      config = undefined;
    }
    const agentId = resolveDefaultAgentId(config);
    const tool = createOcVaultManageTool({
      agentId,
      sessionKey: "operator-ui:vault",
      senderIsOwner: true,
      operatorUi: true,
      projectId,
      config,
    });
    if (!tool) {
      json(res, 403, { ok: false, error: "access_denied" });
      return;
    }
    const result = await tool.execute("operator-ui", toolBody);
    const text = result.content.find((entry) => entry.type === "text")?.text ?? "";
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { ok: false, error: "vault_unavailable" };
    }
    if (!("isError" in result) || result.isError !== true) {
      json(res, 200, payload);
      return;
    }
    const error =
      payload && typeof payload === "object" ? (payload as { error?: unknown }).error : undefined;
    const statusCode =
      error === "access_denied"
        ? 403
        : error === "invalid_request"
          ? 400
          : error === "item_in_use"
            ? 409
            : 503;
    json(res, statusCode, payload);
    return;
  }

  if (action === "store" && req.method === "POST") {
    const body = await readJsonBody(req);
    const value = typeof body.value === "string" ? body.value : "";
    if (!value) {
      json(res, 400, { error: "invalid_request", message: "Missing value" });
      return;
    }
    // Pick the TTL. The body may hint a value (UI historically sends 120s
    // when the chat-redaction window was 2 min) but owner agents (main +
    // any recorded owner) get the much longer 24h window so the working-
    // session lifetime, not the TTL, is what governs expiry. Use the MAX
    // of the two so neither side has to know about the other. Non-owner
    // callers keep the 1h default.
    const bodyTtl = typeof body.ttl === "number" && body.ttl > 0 ? body.ttl * 1000 : 0;
    const agentId = typeof body.agentId === "string" ? body.agentId : null;
    const agentTtl = ttlForAgent(agentId);
    const ttl = Math.max(bodyTtl, agentTtl);
    const token = vaultStore(value, ttl);
    const expiresAt = Date.now() + ttl;

    // Optional persistence writes the value into the encrypted durable vault.
    // The temporary token remains independent and reusable until the agent
    // explicitly invalidates it or the TTL expires.
    const persist = body.persist as
      | {
          name?: unknown;
          fieldId?: unknown;
          title?: unknown;
          description?: unknown;
          kind?: unknown;
          tags?: unknown;
          aliases?: unknown;
        }
      | undefined;
    if (persist && typeof persist.name === "string" && persist.name.length > 0) {
      try {
        const saved = await saveUserPromptVaultCredential({
          name: persist.name,
          value,
          agentId: typeof body.agentId === "string" ? body.agentId : undefined,
          fieldId: typeof persist.fieldId === "string" ? persist.fieldId : undefined,
          title: typeof persist.title === "string" ? persist.title : undefined,
          description: typeof persist.description === "string" ? persist.description : undefined,
          kind: typeof persist.kind === "string" ? persist.kind : undefined,
          tags: Array.isArray(persist.tags)
            ? persist.tags.filter((entry): entry is string => typeof entry === "string")
            : undefined,
          aliases: Array.isArray(persist.aliases)
            ? persist.aliases.filter((entry): entry is string => typeof entry === "string")
            : undefined,
        });
        json(res, 200, {
          token,
          expiresAt,
          ttlMs: ttl,
          persisted: {
            name: saved.name,
            ref: saved.ref,
            secretRef: saved.ref,
          },
        });
        return;
      } catch (err: any) {
        const code = err instanceof InvalidCredentialNameError ? 400 : 500;
        const errorCode =
          err instanceof InvalidCredentialNameError ? "invalid_name" : "persist_failed";
        json(res, code, { error: errorCode, message: err?.message ?? String(err) });
        return;
      }
    }

    json(res, 200, { token, expiresAt, ttlMs: ttl });
    return;
  }

  if (action === "invalidate" && req.method === "POST") {
    const body = await readJsonBody(req);
    const token = typeof body.token === "string" ? body.token : "";
    if (!token.startsWith("vault:")) {
      json(res, 400, { error: "invalid_request", message: "Missing or invalid token" });
      return;
    }
    json(res, 200, { invalidated: vaultInvalidate(token) });
    return;
  }

  json(res, 404, { error: "not_found", message: "Unknown vault action" });
}

// ---------------------------------------------------------------------------
// Legacy HTTP device bootstrap token issuance for trusted server-side callers
// ---------------------------------------------------------------------------

// Must match the role + scopes the web UI requests on connect
// (ui/src/gateway/client.ts `sendConnectRequest`). verifyDeviceBootstrapToken
// rejects a token whose role/scope profile does not match the redeeming
// connection's, so keep these in lockstep with the client.
const DEVICE_BOOTSTRAP_OPERATOR_ROLES = ["operator"];
const DEVICE_BOOTSTRAP_OPERATOR_SCOPES = [
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.pairing",
];

/**
 * Mint a short-lived, single-use device bootstrap token. A trusted caller uses
 * its gateway bearer after authenticating a user, then hands the token to that
 * user's browser. The browser redeems it once on connect to pair
 * its device identity and receive a durable, revocable per-device token. This is
 * how we stop handing the shared master gateway token to browsers.
 */
async function handleDeviceBootstrap(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, UPLOAD_CORS_HEADERS);
    res.end();
    return;
  }

  // Bearer = gateway token. Only trusted server-side callers hold it, so
  // possession is the authority to mint. Relay the result only to a browser
  // that caller has already authenticated.
  if (!checkAuth(req, url)) {
    json(res, 401, { error: "unauthorized", message: "Missing or invalid bearer token" });
    return;
  }

  if (req.method !== "POST") {
    json(res, 405, { error: "method_not_allowed", message: "Use POST" });
    return;
  }

  const action = url.pathname.slice(`${DEVICE_BOOTSTRAP_BASE_PATH}/`.length);
  if (action !== "issue") {
    json(res, 404, { error: "not_found", message: "Unknown device-bootstrap endpoint." });
    return;
  }

  try {
    const result = await issueDeviceBootstrapToken({
      roles: DEVICE_BOOTSTRAP_OPERATOR_ROLES,
      scopes: DEVICE_BOOTSTRAP_OPERATOR_SCOPES,
    });
    json(res, 200, { ok: true, token: result.token, expiresAtMs: result.expiresAtMs });
  } catch (error) {
    json(res, 500, {
      error: "device_bootstrap_error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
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

  if (url.pathname === MEDIA_FILE_PATH) {
    await handleMediaFile(req, res, url);
    return true;
  }

  if (
    url.pathname === WORKSPACE_UPLOAD_BASE_PATH ||
    url.pathname.startsWith(`${WORKSPACE_UPLOAD_BASE_PATH}/`)
  ) {
    await handleWorkspaceUpload(req, res, url);
    return true;
  }

  if (
    url.pathname === VOICE_SESSION_BASE_PATH ||
    url.pathname.startsWith(`${VOICE_SESSION_BASE_PATH}/`)
  ) {
    await handleVoiceSession(req, res, url);
    return true;
  }

  if (
    url.pathname === VOICE_CREDENTIAL_BASE_PATH ||
    url.pathname.startsWith(`${VOICE_CREDENTIAL_BASE_PATH}/`)
  ) {
    await handleVoiceCredential(req, res, url);
    return true;
  }

  if (url.pathname.startsWith(`${VAULT_BASE_PATH}/`)) {
    await handleVault(req, res, url);
    return true;
  }

  if (
    url.pathname === DEVICE_BOOTSTRAP_BASE_PATH ||
    url.pathname.startsWith(`${DEVICE_BOOTSTRAP_BASE_PATH}/`)
  ) {
    await handleDeviceBootstrap(req, res, url);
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
    await sendIndexHtml(res, idx);
    return true;
  }

  const mime = MIME[extname(abs)] ?? "application/octet-stream";
  if (mime === "text/html") {
    await sendIndexHtml(res, abs);
    return true;
  }
  const cache = mime === "text/html" ? "no-store" : "public, max-age=31536000, immutable";
  res.writeHead(200, { "Content-Type": mime, "Cache-Control": cache });
  createReadStream(abs).pipe(res);
  return true;
}
