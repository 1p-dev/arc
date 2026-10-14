import { createOcVaultManageTool } from "../../agents/tools/oc-vault-manage-tool.js";
import {
  playerOneStatePath,
  isWithin,
  relativeWithin,
  resolvePlayerOneConfigPath,
  resolvePlayerOneStateDir,
} from "../../canon/paths.js";
import { VAULT_IMPORT_CAPABILITY_HEADER, VAULT_IMPORT_RUNTIME_HEADER } from "../../canon/wire-headers.js";
import { issueDeviceBootstrapToken } from "../../infra/device-bootstrap.js";
import { resolveManagedPlayerOneTmpDir } from "../../infra/managed-temp.js";
import { INBOUND_MEDIA_RELATIVE_DIR } from "../../sessions/generated-media-destination.js";
import { resolveDefaultAgentId } from "../../vault/access.js";
import type { VaultToolContext } from "../../vault/access.js";
import { VAULT_CAPTURE_MAX_BYTES, vaultAgentImportStore, vaultCaptureStore } from "../../vault/capture.js";
import type { VaultCaptureBinding, VaultCaptureIntent } from "../../vault/capture.js";
import { getCardVaultTickets, isCardVaultTicket } from "../../ui-cards/vault-tickets.js";
import { vaultCorsHeaders, vaultRequestOrigin } from "../../vault/cors.js";
import { isDirectLoopbackVaultImport } from "../../vault/import-http.js";
import { getVaultService } from "../../vault/runtime.js";
import { ttlForAgent, vaultInvalidate, vaultStore } from "../../vault/secret-transport.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultStoredItem } from "../../vault/types.js";
import { InvalidCredentialNameError } from "../../vault/user-prompt-credentials.js";
import {
  saveAgentImportedVaultCredential,
  saveUserPromptVaultCredential,
  VaultCredentialKindChangeError,
  VaultCredentialNameOwnedError,
} from "../../vault/user-prompt-vault.js";
import { getVoiceBotPublicUrl, setAgentVoiceConfig } from "../../voice/config.js";
import { listVoiceCredentials, removeVoiceCredential, resolveVoiceCredentials } from "../../voice/credentials.js";
import {
  endVoiceSession,
  getVoiceSession,
  primeVoiceCall,
  recordVoiceCallEnded,
  startVoiceSession,
} from "../../voice/sessions.js";
import { linkVoiceCredentialRef } from "../../voice/setup-tool.js";
import { getVoiceTunnelClient } from "../../voice/tunnel-runtime.js";
import { WORKSPACE_FILE_CACHE_CONTROL, buildWorkspaceFileEtag } from "../../workspaces/file-cache.js";
import { writeWorkspaceFileFromLocalPath } from "../../workspaces/files.js";
import { workspaceGet } from "../../workspaces/manager.js";
import { isPowerPointPath, renderPowerPointPreviewPdf } from "../../workspaces/pptx-preview.js";
import { ADMIN_SCOPE, operatorScopesSatisfy, WRITE_SCOPE, type OperatorScope } from "../method-scopes.js";
import { resolveByteRange, satisfiedContentRange, unsatisfiedContentRange } from "./byte-range.js";
// eslint-disable-next-line -- verbatim-move alias for the seam name
const getStateDir = (): string => resolvePlayerOneStateDir();
// eslint-disable-next-line -- verbatim-move alias for the seam name
const getConfigPath = (): string => resolvePlayerOneConfigPath();
// eslint-disable-next-line -- verbatim-move alias for the seam name
const statePath = playerOneStatePath;
import { createHash, createHmac, randomUUID, timingSafeEqual } from "crypto";
import { createReadStream, readFileSync } from "fs";
import { appendFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, truncate, writeFile } from "fs/promises";
import type { IncomingMessage, ServerResponse } from "http";
import * as path from "path";

const { join, resolve, sep, basename } = path;

const PREFIX = "/__jobs__";
const WORKSPACE_FILE_PATH = "/__jobs__/workspace-file";
const MEDIA_FILE_PATH = "/__jobs__/media-file";
/** Where the media store keeps what channels receive (`saveMediaBuffer`'s default subdir). */
const MEDIA_STORE_INBOUND_DIR = ["inbound"] as const;
/** Where a chat workspace keeps its copies of received media. */
const WORKSPACE_INBOUND_MEDIA_DIR = INBOUND_MEDIA_RELATIVE_DIR.split("/");
const WORKSPACE_UPLOAD_BASE_PATH = "/__jobs__/workspace-upload";
const VOICE_SESSION_BASE_PATH = "/__jobs__/voice-session";
const VOICE_CREDENTIAL_BASE_PATH = "/__jobs__/voice-credential";
const VAULT_BASE_PATH = "/__jobs__/vault";
const DEVICE_BOOTSTRAP_BASE_PATH = "/__jobs__/device-bootstrap";
const SIGNED_URL_WINDOW_SECONDS = 7 * 24 * 60 * 60;
const SIGNED_URL_MAX_FUTURE_SECONDS = SIGNED_URL_WINDOW_SECONDS * 2 + 300;
const UPLOAD_TMP_DIR = resolve(resolveManagedPlayerOneTmpDir(), "workspace-uploads");
const UPLOAD_STALE_MS = 24 * 60 * 60 * 1000;
const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** A workspace upload's cap. Backup parts are admitted by free space instead (`backup/import-staging.ts`). */
const MAX_UPLOAD_FILE_SIZE = 1_000_000_000;
const MAX_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

// Backup-import uploads. importId is an exportId-shaped token and feeds the
// staging path. The file name is only a hint: a part is identified by its own
// `part.json` (or, encrypted, by its name parsed tolerantly), and staged under
// its canonical name, so a renamed download still restores. The hint is never
// a path: anything with a separator or a control character is refused.
const BACKUP_IMPORT_ID_RE = /^[0-9a-z]{1,64}$/i;
const BACKUP_NAME_HINT_MAX = 255;

function isBackupNameHint(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= BACKUP_NAME_HINT_MAX &&
    basename(name) === name &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !hasControlCharacter(name) &&
    name !== "." &&
    name !== ".."
  );
}

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) < 0x20) {
      return true;
    }
  }
  return false;
}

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
  // What an HTML file previewed in a tab loads from its own folder (planning/panels ruling 43): with `nosniff` a
  // stylesheet or a script served as octet-stream is refused. HTML itself stays a download here, so a page opened by
  // its link never runs on the instance's origin; a preview draws it in a sandboxed frame from its text.
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

// Cache the token discovered from 1p.json so we don't hit the disk on
// every HTTP request. `null` = checked and absent; `undefined` = not yet
// checked. Cleared lazily — restart the runtime after rotating the file.
let cachedConfigToken: string | null | undefined;

function readGatewayTokenFromConfig(): string | undefined {
  if (cachedConfigToken !== undefined) {
    return cachedConfigToken ?? undefined;
  }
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
  // local dev falls back to gateway.auth.token in 1p.json
  // so the supervisor's `pnpm gateway:dev` (which doesn't export the token
  // env var) can still serve /__jobs__/* uploads without manual env setup.
  return (
    process.env.PLAYER_ONE_GATEWAY_TOKEN?.trim() ||
    process.env.CLAWDBOT_GATEWAY_TOKEN?.trim() ||
    readGatewayTokenFromConfig() ||
    undefined
  );
}

/**
 * The id the voice tunnel connects with, for the legacy voice-session route's
 * answer: read from the tunnel client itself, so it is the id the voice-bot
 * routes this runtime's calls by and there is no second derivation to drift.
 * Undefined when this runtime has no voice tunnel.
 */
export function getVoiceGatewayId(): string | undefined {
  return getVoiceTunnelClient()?.getGatewayId();
}

function timingSafeCompare(a: string, b: string): boolean {
  try {
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    if (ba.length !== bb.length) {
      return false;
    }
    return timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

/** HMAC-SHA256 of message using secret, returned as hex. */
function hmacHex(secret: string, message: string): string {
  return createHmac("sha256", secret).update(message).digest("hex");
}

// Resolve a device's current operator token from the runtime's paired-devices
// store, so signed media URLs can be verified with the PER-DEVICE token instead
// of the shared master token (which is no longer handed to browsers). Cached
// briefly to avoid a disk read per file request; revoked tokens are skipped (so
// a revoked device's previously-signed URLs stop resolving).
type DeviceOperatorToken = { token: string; scopes: string[] };
let cachedDeviceTokens: { at: number; map: Record<string, DeviceOperatorToken> } | null = null;
function loadDeviceTokenMap(): Record<string, DeviceOperatorToken> {
  const now = Date.now();
  if (!cachedDeviceTokens || now - cachedDeviceTokens.at > 5000) {
    const map: Record<string, DeviceOperatorToken> = {};
    try {
      const pairedPath = join(getStateDir(), "devices", "paired.json");
      const parsed = JSON.parse(readFileSync(pairedPath, "utf-8")) as Record<
        string,
        { tokens?: { operator?: { token?: unknown; scopes?: unknown; revokedAtMs?: unknown } } }
      >;
      for (const [id, d] of Object.entries(parsed)) {
        const tok = d?.tokens?.operator;
        if (typeof tok?.token === "string" && tok.token && !tok.revokedAtMs) {
          const scopes = Array.isArray(tok.scopes)
            ? tok.scopes.filter((scope): scope is string => typeof scope === "string")
            : [];
          map[id] = { token: tok.token, scopes };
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
  if (!deviceId) {
    return undefined;
  }
  return loadDeviceTokenMap()[deviceId]?.token;
}

// The scopes of the non-revoked paired device whose operator token `bearer` is,
// or undefined. A Bearer header carries no deviceId, so every known device
// token is compared (timing-safe). A revoked token is dropped from the map, so
// it stops working.
function deviceScopesForBearer(bearer: string): string[] | undefined {
  if (!bearer) {
    return undefined;
  }
  let matched: string[] | undefined;
  for (const entry of Object.values(loadDeviceTokenMap())) {
    if (timingSafeCompare(entry.token, bearer)) {
      matched = entry.scopes;
    }
  }
  return matched;
}

type HeaderCarrier = { headers?: IncomingMessage["headers"] };

function readBearer(req: HeaderCarrier): string | undefined {
  const authHeader = req.headers?.authorization;
  return authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
}

/**
 * Header-only auth, for every route here except the two file reads.
 *
 * The shared runtime token passes (trusted server-side callers). A paired
 * device's operator token passes only where the route names `deviceScope` and
 * the device holds it, the same rule the gateway methods apply. Query-string
 * signatures are never read: they exist so the browser can put a file in an
 * `<img>` or `<video>` without a header, and they authorise those reads only.
 */
function checkBearerAuth(req: HeaderCarrier, opts: { deviceScope?: OperatorScope } = {}): boolean {
  const secret = getGatewayToken(); // secret-scan-ok: reads the configured token, holds no literal
  const bearer = readBearer(req);
  if (!secret || !bearer) {
    return false;
  }
  if (timingSafeCompare(secret, bearer)) {
    return true;
  }
  if (!opts.deviceScope) {
    return false;
  }
  const scopes = deviceScopesForBearer(bearer);
  return scopes !== undefined && operatorScopesSatisfy(scopes, opts.deviceScope);
}

/**
 * A write from outside the `/__jobs__` routes, on a route that is otherwise
 * read without sign-in (an avatar upload under `/__avatars__`): the same
 * header rule as the uploads here, the shared runtime token or a paired
 * device holding the write scope.
 */
export function authorizesOperatorWrite(req: HeaderCarrier): boolean {
  return checkBearerAuth(req, { deviceScope: WRITE_SCOPE });
}

/**
 * Auth for the two file reads (`workspace-file`, `media-file`). Accepts:
 *   1. Authorization: Bearer <token>: the shared runtime token, or any
 *      non-revoked paired device's operator token (browsers hold only theirs).
 *   2. ?expires=<unix>&sig=<hmac> where
 *      hmac = HMAC-SHA256(rawToken, "<expires>:<workspaceId>:<path>")
 *      The URL remains stable within a multi-day bucket. Mutable workspace
 *      responses require ETag revalidation before browser reuse.
 *
 * Legacy `?token=` URLs are still accepted during rollout.
 */
function checkFileReadAuth(req: HeaderCarrier, url: URL): boolean {
  const secret = getGatewayToken();
  if (!secret) {
    return false;
  }

  // 1. Bearer header.
  const bearer = readBearer(req);
  if (bearer) {
    if (timingSafeCompare(secret, bearer)) {
      return true;
    }
    if (deviceScopesForBearer(bearer) !== undefined) {
      return true;
    }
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
        if (deviceToken && timingSafeCompare(hmacHex(deviceToken, message), sig)) {
          return true;
        }
        // Shared-token signature: server-side callers + backward compatibility.
        if (timingSafeCompare(hmacHex(secret, message), sig)) {
          return true;
        }
      }
    }
  }

  // 3. Legacy HMAC query-param token
  const token = url.searchParams.get("token");
  if (!token) {
    return false;
  }

  const workspaceId = url.searchParams.get("workspaceId") ?? "";
  const filePath = url.searchParams.get("path") ?? "";
  const now = Math.floor(Date.now() / 1000);
  const window = Math.floor(now / 300);

  // Accept current and previous window
  for (const w of [window, window - 1]) {
    const expected = hmacHex(secret, `${w}:${workspaceId}:${filePath}`);
    if (timingSafeCompare(expected, token)) {
      return true;
    }
  }

  return false;
}

function buildContentDisposition(fileName: string, kind: "inline" | "attachment"): string {
  const asciiName = fileName.replace(/["\\\r\n]/g, "_");
  const encodedName = encodeURIComponent(fileName);
  return `${kind}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`;
}

/**
 * The MIME type a workspace file is served under. Text types carry an
 * explicit UTF-8 charset: without it a browser opening a signed link decodes
 * the body as Windows-1252 and every emoji and dash comes out as mojibake
 * (a job's cleanup-report.md on mai, 2026-09-13).
 */
export function workspaceFileMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const mime = WORKSPACE_MIME[ext] ?? "application/octet-stream";
  return withUtf8Charset(mime);
}

/**
 * Headers for an SVG that arrived from outside, through a channel.
 *
 * An SVG is a document that can carry script, and these routes serve on the
 * instance's own origin, so a stranger's picture opened in a tab would run as
 * the operator's page. A file under the media store's `inbound/`, or a chat
 * workspace's `media/inbound/` copy of one, gets a policy that keeps the
 * picture and drops everything else: no script, no fetch, nothing loaded from
 * elsewhere, an opaque origin. Shown in an `<img>` it renders as before (a
 * picture's own response policy does not apply there). Everything else on
 * these routes, including SVG and HTML the agents write anywhere else in a
 * workspace, is served exactly as before: those are the operator's own pages.
 */
const INBOUND_SVG_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
  "X-Content-Type-Options": "nosniff",
};

function inboundSvgHeaders(mime: string, relativePath: string | null, inboundDir: readonly string[]) {
  if (mime !== "image/svg+xml" || relativePath === null) {
    return {};
  }
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  const inbound = inboundDir.every((segment, index) => segments[index] === segment);
  return inbound && segments.length > inboundDir.length ? INBOUND_SVG_HEADERS : {};
}

function withUtf8Charset(mime: string): string {
  if (mime.includes(";")) {
    return mime;
  }
  if (mime.startsWith("text/") || mime === "application/json") {
    return `${mime}; charset=utf-8`;
  }
  return mime;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Range",
  "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length, ETag, Last-Modified",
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
  /** For kind="backup-import": where the chunks are written, inside the import's staging directory. */
  dataPath?: string;
  /** Durable receipt retained after a workspace upload has been committed. */
  completed?: WorkspaceUploadCompletionReceipt;
}

function json(res: ServerResponse, status: number, payload: unknown, headers?: Record<string, string>) {
  res.writeHead(status, {
    ...UPLOAD_CORS_HEADERS,
    "Content-Type": "application/json",
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function isValidUploadId(uploadId: string): boolean {
  return UPLOAD_ID_RE.test(uploadId);
}

function uploadSessionPath(uploadId: string, extension: ".json" | ".part"): string {
  if (!isValidUploadId(uploadId)) {
    throw new Error("invalid_upload_id");
  }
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

/** Where this session's bytes are: a backup part's in its import's staging, a workspace file's in the upload temp dir. */
function sessionDataPath(meta: UploadSessionMeta): string {
  return meta.kind === "backup-import" && meta.dataPath ? meta.dataPath : uploadDataPath(meta.uploadId);
}

async function cleanupStaleUploadSessions(): Promise<void> {
  await mkdir(UPLOAD_TMP_DIR, { recursive: true });
  const now = Date.now();
  const entries = await readdir(UPLOAD_TMP_DIR).catch(() => []);
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.endsWith(".json")) {
        return;
      }
      const uploadId = entry.slice(0, -5);
      if (!isValidUploadId(uploadId)) {
        return;
      }
      await withUploadSessionLock(uploadId, async () => {
        const meta = await readUploadMeta(uploadId);
        if (!meta) {
          await removeUploadSession(uploadId);
          return;
        }
        const updatedAt = new Date(meta.updatedAt).getTime();
        const closed = meta.kind === "backup-import" && (!meta.importId || !(await backupImportOpen(meta.importId)));
        if (Number.isNaN(updatedAt) || now - updatedAt > UPLOAD_STALE_MS || closed) {
          await removeUploadSession(uploadId, meta);
        }
      });
    }),
  );
}

async function readUploadMeta(uploadId: string): Promise<UploadSessionMeta | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(uploadMetaPath(uploadId), "utf8"));
  } catch {
    return null;
  }
  return await checkedUploadMeta(uploadId, parsed);
}

/**
 * A session record as stored, checked before anything acts on it. Nothing
 * read from disk names a path: the record must be this upload's, a backup
 * part's import id must be an import id, and a backup part's bytes are always
 * at its import's `.incoming/<uploadId>.part`, recomputed here and never taken
 * from the record. Null for a record that fails any of it.
 */
async function checkedUploadMeta(uploadId: string, parsed: unknown): Promise<UploadSessionMeta | null> {
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const meta = parsed as UploadSessionMeta;
  if (meta.uploadId !== uploadId) {
    return null;
  }
  if (meta.kind === "backup-import") {
    if (typeof meta.importId !== "string" || !BACKUP_IMPORT_ID_RE.test(meta.importId)) {
      return null;
    }
    const { incomingPartPathFor } = await import("../../backup/import-staging.js");
    return { ...meta, dataPath: incomingPartPathFor(meta.importId, uploadId) };
  }
  const { importId: _importId, dataPath: _dataPath, ...workspace } = meta;
  return { ...workspace, kind: "workspace" };
}

async function writeUploadMeta(meta: UploadSessionMeta): Promise<void> {
  await mkdir(UPLOAD_TMP_DIR, { recursive: true });
  const target = uploadMetaPath(meta.uploadId);
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  // The data path is never stored: it is recomputed from the ids on every read.
  const { dataPath: _dataPath, ...stored } = meta;
  await writeFile(temporary, JSON.stringify(stored), "utf8");
  try {
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * End a session: its record, its bytes and, for a backup part, the space it
 * held. Every path is derived from the (checked) ids; the backup part's bytes
 * go through the staging owner (`forgetIncomingUpload`).
 */
async function removeUploadSession(uploadId: string, known?: UploadSessionMeta | null): Promise<void> {
  const meta = known ?? (await readUploadMeta(uploadId));
  await Promise.allSettled([
    rm(uploadMetaPath(uploadId), { force: true }),
    rm(uploadDataPath(uploadId), { force: true }),
  ]);
  if (meta?.kind === "backup-import" && meta.importId) {
    const { forgetIncomingUpload } = await import("../../backup/import-staging.js");
    await forgetIncomingUpload(meta.importId, uploadId).catch(() => undefined);
  }
}

/**
 * A backup part can carry every secret of an instance and a restore replaces
 * its stores, so every step of a backup-import upload needs what the
 * restore's own methods need: the shared token, or a paired device holding
 * `operator.admin`, in the Authorization header. Answers 403 and returns true
 * when the caller does not.
 */
function refuseBackupUpload(req: HeaderCarrier, res: ServerResponse): boolean {
  if (checkBearerAuth(req, { deviceScope: ADMIN_SCOPE })) {
    return false;
  }
  json(res, 403, { error: "forbidden", message: "Restoring a backup needs an operator with admin rights" });
  return true;
}

/** Whether the import still takes parts: not cancelled, previewed, applied or gone. */
async function backupImportOpen(importId: string): Promise<boolean> {
  const { getImport } = await import("../../backup/registry.js");
  const status = getImport(importId)?.status;
  return status === "uploading" || status === "staged";
}

/**
 * The checks every step of an existing backup-part session passes first: the
 * caller may restore, and the import still takes parts (a session of a
 * cancelled or finished import is removed). Answers and returns true when not.
 */
async function refuseBackupSession(
  req: HeaderCarrier,
  res: ServerResponse,
  uploadId: string,
  meta: UploadSessionMeta,
): Promise<boolean> {
  if (meta.kind !== "backup-import") {
    return false;
  }
  if (refuseBackupUpload(req, res)) {
    return true;
  }
  if (!meta.importId || !(await backupImportOpen(meta.importId))) {
    await removeUploadSession(uploadId, meta);
    json(res, 409, {
      error: "import_closed",
      message: "This restore takes no more files; start a new one to add them",
    });
    return true;
  }
  return false;
}

const uploadSessionLocks = new Map<string, Promise<void>>();

async function withUploadSessionLock<T>(uploadId: string, operation: () => Promise<T>): Promise<T> {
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
    if (uploadSessionLocks.get(uploadId) === current) {
      uploadSessionLocks.delete(uploadId);
    }
  }
}

async function reconcileUploadData(meta: UploadSessionMeta): Promise<void> {
  if (meta.kind !== "backup-import" && meta.completed) {
    await rm(uploadDataPath(meta.uploadId), { force: true });
    return;
  }
  const dataPath = sessionDataPath(meta);
  let dataStat;
  try {
    dataStat = await lstat(dataPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && meta.receivedBytes === 0) {
      await mkdir(path.dirname(dataPath), { recursive: true });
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

async function handleVoiceSession(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, UPLOAD_CORS_HEADERS);
    res.end();
    return;
  }

  if (!checkBearerAuth(req)) {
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
  const sessionKey = typeof payload?.sessionKey === "string" ? payload.sessionKey : payload?.session_key;
  const callId = typeof payload?.callId === "string" ? payload.callId : payload?.call_id;
  const instanceId = typeof payload?.instanceId === "string" ? payload.instanceId : payload?.instance_id;

  try {
    if (action === "start") {
      // Reconnects of a live call (start against a registered sessionKey)
      // skip the call-started entry, same as the runtime RPC path.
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
        ttsVoiceId: payload?.ttsVoiceId ?? payload?.tts_voice_id ?? payload?.voiceId ?? payload?.voice_id,
        ttsInstructions: payload?.ttsInstructions ?? payload?.tts_instructions,
        ttsSpeed:
          payload?.ttsSpeed != null
            ? Number(payload.ttsSpeed)
            : payload?.tts_speed != null
              ? Number(payload.tts_speed)
              : undefined,
        ttsCredentialId: payload?.ttsCredentialId ?? payload?.tts_credential_id,
        metadata:
          payload?.metadata && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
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
      if (payload?.ttsSpeed != null) {
        patch.ttsSpeed = Number(payload.ttsSpeed);
      }
      if (payload?.ttsVoiceId != null) {
        patch.ttsVoiceId = String(payload.ttsVoiceId);
      }
      if (payload?.ttsModel != null) {
        patch.ttsModel = String(payload.ttsModel);
      }
      if (payload?.ttsInstructions != null) {
        patch.ttsInstructions = String(payload.ttsInstructions);
      }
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

async function handleVoiceCredential(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, UPLOAD_CORS_HEADERS);
    res.end();
    return;
  }

  if (!checkBearerAuth(req)) {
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
      const result = await linkVoiceCredentialRef(
        {
          provider: payload?.provider,
          credentialRef: payload?.credentialRef ?? payload?.credential_ref,
          projectId: payload?.projectId ?? payload?.project_id,
        },
        {
          stateDir: getStateDir(),
        },
      );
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

async function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  const body = await readRequestBody(req, maxBytes);
  if (body.length === 0) {
    return {};
  }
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
      if (error instanceof Error && error.message === "workspace_file_exists") {
        throw error;
      }
    }
  }
}

/**
 * The file a read serves, judged by what is on disk: its real path, every
 * symlink followed, must stay inside the root's real path. The lexical check
 * before it only catches `..` in the request; a symlink inside the tree that
 * leads out of it (planted, or swapped in after a link to the file was shared)
 * passed it and was followed (planning/panels B29). Workspaces hold no
 * symlinks out by design: mounts are synced copies.
 */
async function realFileWithin(
  root: string,
  abs: string,
): Promise<{ ok: true; path: string } | { ok: false; status: 403 | 404 }> {
  let realRoot: string;
  let realTarget: string;
  try {
    [realRoot, realTarget] = await Promise.all([realpath(root), realpath(abs)]);
  } catch {
    return { ok: false, status: 404 };
  }
  return realTarget !== realRoot && isWithin(realRoot, realTarget)
    ? { ok: true, path: realTarget }
    : { ok: false, status: 403 };
}

async function handleWorkspaceFile(req: any, res: any, url: URL): Promise<void> {
  // Handle CORS preflight (triggered by the Authorization header).
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (!checkFileReadAuth(req, url)) {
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
  const contained = await realFileWithin(workspaceBase, abs);
  if (!contained.ok) {
    res.writeHead(contained.status, { ...CORS_HEADERS, "Content-Type": "text/plain" });
    res.end(contained.status === 403 ? "Forbidden" : "File not found");
    return;
  }
  // Read through the real path from here on, so the file served is the one just checked.
  const realAbs = contained.path;

  let fileStat: Awaited<ReturnType<typeof stat>>;
  try {
    fileStat = await stat(realAbs);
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
  let responsePath = realAbs;
  let mime = workspaceFileMime(abs);
  let fileSize = fileStat.size;
  if (wantsPowerPointPreview) {
    if (!isPowerPointPath(abs)) {
      res.writeHead(400, { ...CORS_HEADERS, "Content-Type": "text/plain" });
      res.end("PDF preview is only available for PowerPoint files");
      return;
    }
    try {
      responsePath = await renderPowerPointPreviewPdf(realAbs);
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
    ...inboundSvgHeaders(mime, relativeWithin(workspaceBase, abs), WORKSPACE_INBOUND_MEDIA_DIR),
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": WORKSPACE_FILE_CACHE_CONTROL,
    ETag: etag,
    "Last-Modified": lastModified,
    Vary: "Authorization",
    // Browser-native saves (PDF-viewer download, right-click save-as) use this
    // name; without it they fall back to the URL's last segment, "workspace-file".
    "Content-Disposition": buildContentDisposition(downloadName, forceDownload ? "attachment" : "inline"),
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
    // Through the shared parser (`./byte-range.ts`), which is where this route's
    // own two defects were fixed: a suffix range served the head of the file at
    // the right length, and a bare `bytes=-` served the whole of it.
    const requested = resolveByteRange(rangeHeader, fileSize);
    if (requested.kind !== "range") {
      res.writeHead(416, { ...CORS_HEADERS, "Content-Range": unsatisfiedContentRange(fileSize) });
      res.end();
      return;
    }
    const { start, end } = requested;
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      ...commonHeaders,
      "Content-Length": chunkSize,
      "Content-Range": satisfiedContentRange(start, end, fileSize),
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
 * Serve files from ~/.1p/media/ (generated images, TTS output, etc.).
 * Accepts a `path` query param with the absolute path and validates it lives
 * under the media root.
 */
async function handleMediaFile(req: any, res: any, url: URL): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (!checkFileReadAuth(req, url)) {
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

  // Security: only allow files under the state dir's `media/`.
  //
  // Spelling-aware: the root is derived fresh from the resolver while the
  // `path` query parameter is a PERSISTED absolute media path minted when a
  // message was stored. Raw, every media URL written before the 2026-09-02
  // spelling flip answers 403 and existing chat history stops rendering its
  // images and audio. A path under neither spelling is still forbidden, and so
  // is the root directory itself.
  const mediaRoot = resolve(statePath("media"));
  const abs = resolve(filePath);
  if (abs === mediaRoot || !isWithin(mediaRoot, abs)) {
    res.writeHead(403, { ...CORS_HEADERS, "Content-Type": "text/plain" });
    res.end("Forbidden");
    return;
  }
  const contained = await realFileWithin(mediaRoot, abs);
  if (!contained.ok) {
    res.writeHead(contained.status, { ...CORS_HEADERS, "Content-Type": "text/plain" });
    res.end(contained.status === 403 ? "Forbidden" : "File not found");
    return;
  }
  const realAbs = contained.path;

  let fileStat: Awaited<ReturnType<typeof stat>>;
  try {
    fileStat = await stat(realAbs);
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
    ...inboundSvgHeaders(mime, relativeWithin(mediaRoot, abs), MEDIA_STORE_INBOUND_DIR),
    "Content-Type": mime,
    "Content-Length": fileSize,
    // Names browser-native saves; media URLs otherwise save as "media-file".
    "Content-Disposition": buildContentDisposition(basename(abs), "inline"),
    "Cache-Control": "private, max-age=86400, immutable",
  });
  createReadStream(realAbs).pipe(res);
}

async function handleWorkspaceUpload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, UPLOAD_CORS_HEADERS);
    res.end();
    return;
  }

  // Writes: a header token only, and a paired device must hold the write
  // scope (`workspace.files.upload` and `backup.import.create` need it over
  // the gateway too). A signed file link never authorises an upload.
  if (!checkBearerAuth(req, { deviceScope: WRITE_SCOPE })) {
    json(res, 401, { error: "unauthorized", message: "Unauthorized" }, { "WWW-Authenticate": "Bearer" });
    return;
  }

  await cleanupStaleUploadSessions();

  const action = url.pathname.slice(WORKSPACE_UPLOAD_BASE_PATH.length).replace(/^\/+/, "") || "start";

  try {
    if (action === "start") {
      if (req.method !== "POST") {
        json(res, 405, { error: "method_not_allowed", message: "Method not allowed" });
        return;
      }
      const body = await readJsonBody(req);
      const totalBytes = typeof body.totalBytes === "number" ? body.totalBytes : Number(body.totalBytes);
      const overwrite = body.overwrite === true;

      if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
        json(res, 400, { error: "invalid_request", message: "Missing or invalid totalBytes" });
        return;
      }

      // Backup-import target: upload a part straight into the import's staging
      // directory, admitted by free space rather than a size cap.
      const target = body.target as { type?: string; importId?: string; filename?: string } | undefined;
      if (target && target.type === "backup-import") {
        if (refuseBackupUpload(req, res)) {
          return;
        }
        const importId = typeof target.importId === "string" ? target.importId : "";
        const filename = typeof target.filename === "string" ? target.filename : "";
        if (!importId || !filename) {
          json(res, 400, { error: "invalid_request", message: "Missing importId or filename" });
          return;
        }
        // The import id feeds the staging path; the name is only a hint and
        // never a path.
        if (!BACKUP_IMPORT_ID_RE.test(importId) || !isBackupNameHint(filename)) {
          json(res, 400, { error: "invalid_request", message: "Invalid backup import target" });
          return;
        }
        const { getImport } = await import("../../backup/registry.js");
        const importRecord = getImport(importId);
        if (!importRecord) {
          json(res, 404, { error: "not_found", message: "Import not found" });
          return;
        }
        if (importRecord.status !== "uploading" && importRecord.status !== "staged") {
          json(res, 409, {
            error: "import_closed",
            message: `This restore is ${importRecord.status}; start a new one to add files`,
          });
          return;
        }
        const staging = await import("../../backup/import-staging.js");
        const uploadId = randomUUID();
        const admitted = await staging.admitStagingBytes(importId, totalBytes);
        if (!admitted.ok) {
          const freeBytes = await staging.stagingFreeBytes();
          json(res, 507, {
            error: "insufficient_storage",
            message: `This part needs ${totalBytes} bytes and ${freeBytes ?? "an unknown number of"} bytes are free: ${admitted.detail}`,
            neededBytes: totalBytes,
            freeBytes,
          });
          return;
        }
        staging.holdUploadSpace(importId, uploadId, admitted.reservation);
        const nowIso = new Date().toISOString();
        const meta: UploadSessionMeta = {
          uploadId,
          workspaceId: "",
          path: filename,
          totalBytes,
          overwrite: true,
          receivedBytes: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
          kind: "backup-import",
          importId,
          dataPath: staging.incomingPartPath(importId, uploadId),
        };
        try {
          await writeUploadMeta(meta);
          await writeFile(meta.dataPath!, Buffer.alloc(0));
          await staging.noteIncomingUpload(importId, uploadId, filename, totalBytes);
        } catch (error) {
          await removeUploadSession(uploadId, meta);
          throw error;
        }
        json(res, 200, { uploadId, receivedBytes: 0, totalBytes });
        return;
      }

      if (totalBytes > MAX_UPLOAD_FILE_SIZE) {
        json(res, 413, {
          error: "workspace_upload_too_large",
          message: "workspace_upload_too_large",
        });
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
        if (await refuseBackupSession(req, res, uploadId, meta)) {
          return;
        }
        await reconcileUploadData(meta);
        const status: Record<string, unknown> = {
          uploadId,
          receivedBytes: meta.receivedBytes,
          totalBytes: meta.totalBytes,
        };
        if (meta.kind !== "backup-import") {
          status.completed = Boolean(meta.completed);
          if (meta.completed) {
            status.size = meta.completed.result.size;
          }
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
        if (await refuseBackupSession(req, res, uploadId, meta)) {
          return;
        }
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

        const staging = meta.kind === "backup-import" ? await import("../../backup/import-staging.js") : null;
        if (staging && meta.importId && !staging.touchUploadSpace(uploadId)) {
          // A restart, or an idle spell, dropped this part's reservation: hold what is still to come.
          const admitted = await staging.admitStagingBytes(meta.importId, meta.totalBytes - meta.receivedBytes);
          if (!admitted.ok) {
            json(res, 507, {
              error: "insufficient_storage",
              message: admitted.detail,
              receivedBytes: meta.receivedBytes,
              totalBytes: meta.totalBytes,
            });
            return;
          }
          staging.holdUploadSpace(meta.importId, uploadId, admitted.reservation);
        }

        const chunk = await readRequestBody(req, MAX_UPLOAD_CHUNK_BYTES);
        if (meta.receivedBytes + chunk.length > meta.totalBytes) {
          json(res, 400, { error: "invalid_request", message: "Chunk exceeds declared upload size" });
          return;
        }

        await appendFile(sessionDataPath(meta), chunk);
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
        if (await refuseBackupSession(req, res, uploadId, meta)) {
          return;
        }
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
          // The chunks are already in the staging directory: the part is
          // identified by its own contents and renamed into place, never
          // copied. Counting in is idempotent per part and promotes the import
          // to "staged" once every part is in; awaited, so the answer reflects
          // the final state and a refusal names its reason.
          const { stageReceivedPart } = await import("../../backup/import-staging.js");
          let staged: Awaited<ReturnType<typeof stageReceivedPart>>;
          try {
            staged = await stageReceivedPart(meta.importId, sessionDataPath(meta), meta.path);
          } catch (err) {
            await removeUploadSession(uploadId, meta);
            json(res, 500, {
              error: "import_part_failed",
              message: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          await removeUploadSession(uploadId, meta);
          if (!staged.ok) {
            json(res, staged.code === "foreign_part" || staged.code === "import_closed" ? 409 : 422, {
              error: staged.code,
              message: staged.message,
              ...(staged.detail ? { detail: staged.detail } : {}),
            });
            return;
          }
          json(res, 200, {
            ok: true,
            importId: meta.importId,
            filename: staged.filename,
            kind: staged.kind,
            ...(staged.kind === "part" ? { partNumber: staged.partNumber } : {}),
            complete: staged.complete,
          });
          return;
        }

        const workspace = await workspaceGet(meta.workspaceId).catch(() => null);
        if (!workspace?.localPath) {
          await removeUploadSession(uploadId);
          json(res, 404, { error: "not_found", message: "Workspace not found" });
          return;
        }

        const ref = { provider: "local" as const, uri: workspace.localPath };
        const result = await writeWorkspaceFileFromLocalPath(ref, meta.path, uploadDataPath(uploadId), meta.overwrite);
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
        const meta = await readUploadMeta(uploadId);
        if (meta?.kind === "backup-import" && refuseBackupUpload(req, res)) {
          return;
        }
        await removeUploadSession(uploadId, meta);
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
  if (!bearer || !origin) {
    return undefined;
  }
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
      typeof body.expiresAt === "number" && Number.isSafeInteger(body.expiresAt) ? body.expiresAt : undefined;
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

/**
 * A capture the vault refused on its own rules, as opposed to one it could not
 * store. The status and code let the browser tell the user why (a name that is
 * somebody else's) instead of showing a generic failure.
 */
function captureRefusal(error: unknown): { status: number; error: string } | undefined {
  if (error instanceof VaultCredentialNameOwnedError) {
    return { status: 409, error: "name_owned" };
  }
  if (error instanceof VaultCredentialKindChangeError) {
    return { status: 409, error: "kind_change" };
  }
  return undefined;
}

/** How the capture route answers a card ticket it will not stage. */
const CARD_STAGE_STATUS = {
  ticket_invalid: 400,
  ticket_used: 409,
  ticket_expired: 410,
  too_many: 429,
} as const;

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

async function handleAgentVaultImport(req: IncomingMessage, res: ServerResponse): Promise<void> {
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
    if (material.length === 0) {
      throw new Error("Vault import material is empty");
    }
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
        message === "body_too_large" ? "Vault import exceeds its size limit" : "Vault import could not be stored",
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
  if (!item.projectId) {
    return;
  }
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
  ) {
    return;
  }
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

  // A header token only; a paired device must hold the write scope.
  if (!checkBearerAuth(req, { deviceScope: WRITE_SCOPE })) {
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
      if (isCardVaultTicket(nonce)) {
        // A card's vault field (planning/ui-cards, lane vault-field): the same
        // route with the card's ticket in place of a capture nonce. The value
        // is staged against the ticket, not saved; the card's accepted answer
        // promotes it. `persist=1` is the field's "Save permanently" tick; what
        // it is saved as comes from the card, never from this request.
        material = await readRequestBody(req, VAULT_CAPTURE_MAX_BYTES);
        if (material.length === 0) {
          throw new Error("Vault capture material is empty");
        }
        const staged = getCardVaultTickets().stage(nonce, material, { persist: url.searchParams.get("persist") === "1" });
        if (!staged.ok) {
          json(res, CARD_STAGE_STATUS[staged.reason], { error: staged.reason, message: staged.message });
          return;
        }
        json(res, 200, { staged: { ticketId: staged.ticketId, name: staged.name, expiresAt: staged.expiresAt } });
        return;
      }
      const capture = vaultCaptureStore.consume(nonce, binding);
      material = await readRequestBody(req, VAULT_CAPTURE_MAX_BYTES);
      if (material.length === 0) {
        throw new Error("Vault capture material is empty");
      }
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
            // Only when the prompt named one: the vault keeps an existing item's
            // kind and gives a new one secret-text, and a default named here
            // would read as a request to retype the item on every re-save.
            kind: persistent?.kind,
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
      const refused = captureRefusal(error);
      json(res, refused?.status ?? (message === "body_too_large" ? 413 : 400), {
        error: refused?.error ?? (message === "body_too_large" ? "capture_too_large" : "capture_failed"),
        message,
      });
    } finally {
      material?.fill(0);
    }
    return;
  }

  if (action === "admin" && req.method === "POST") {
    const body = await readJsonBody(req);
    const projectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : undefined;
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
    const error = payload && typeof payload === "object" ? (payload as { error?: unknown }).error : undefined;
    const statusCode =
      error === "access_denied" ? 403 : error === "invalid_request" ? 400 : error === "item_in_use" ? 409 : 503;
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
        const refused = captureRefusal(err);
        const code = refused?.status ?? (err instanceof InvalidCredentialNameError ? 400 : 500);
        const errorCode =
          refused?.error ?? (err instanceof InvalidCredentialNameError ? "invalid_name" : "persist_failed");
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
 * its runtime bearer after authenticating a user, then hands the token to that
 * user's browser. The browser redeems it once on connect to pair
 * its device identity and receive a durable, revocable per-device token. This is
 * how we stop handing the shared master runtime token to browsers.
 */
async function handleDeviceBootstrap(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, UPLOAD_CORS_HEADERS);
    res.end();
    return;
  }

  // Bearer = runtime token. Only trusted server-side callers hold it, so
  // possession is the authority to mint. Relay the result only to a browser
  // that caller has already authenticated.
  if (!checkBearerAuth(req)) {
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
  if (!url.pathname.startsWith(PREFIX)) {
    return false;
  }

  // Workspace binary file streaming endpoint.
  if (url.pathname === WORKSPACE_FILE_PATH) {
    await handleWorkspaceFile(req, res, url);
    return true;
  }

  if (url.pathname === MEDIA_FILE_PATH) {
    await handleMediaFile(req, res, url);
    return true;
  }

  if (url.pathname === WORKSPACE_UPLOAD_BASE_PATH || url.pathname.startsWith(`${WORKSPACE_UPLOAD_BASE_PATH}/`)) {
    await handleWorkspaceUpload(req, res, url);
    return true;
  }

  if (url.pathname === VOICE_SESSION_BASE_PATH || url.pathname.startsWith(`${VOICE_SESSION_BASE_PATH}/`)) {
    await handleVoiceSession(req, res, url);
    return true;
  }

  if (url.pathname === VOICE_CREDENTIAL_BASE_PATH || url.pathname.startsWith(`${VOICE_CREDENTIAL_BASE_PATH}/`)) {
    await handleVoiceCredential(req, res, url);
    return true;
  }

  if (url.pathname.startsWith(`${VAULT_BASE_PATH}/`)) {
    await handleVault(req, res, url);
    return true;
  }

  if (url.pathname === DEVICE_BOOTSTRAP_BASE_PATH || url.pathname.startsWith(`${DEVICE_BOOTSTRAP_BASE_PATH}/`)) {
    await handleDeviceBootstrap(req, res, url);
    return true;
  }

  // Nothing else under the prefix is this handler's: the UI is served by the
  // runtime's control UI, never from here, and an unmatched path is declined
  // so the runtime answers its own not-found (#651).
  return false;
}
