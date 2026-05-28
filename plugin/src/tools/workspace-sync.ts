import { createHmac, randomUUID } from "crypto";
import * as path from "path";
import { getDb } from "../db.js";
import { getJob } from "../registry.js";
import type {
  OAuthProvider,
  OAuthSession,
  OAuthSessionStatus,
  SyncDirection,
  SyncOperation,
  SyncOperationStatus,
  WorkspaceRemote,
} from "../types.js";

type OAuthTokenResponse = {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
};

type RcloneJobStatus = {
  finished?: boolean;
  success?: boolean;
  error?: string;
  output?: unknown;
  [key: string]: unknown;
};

type Logger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
};

const PROVIDERS: Record<OAuthProvider, {
  authUrl: string;
  tokenUrl: string;
  remoteType: string;
  scope?: string;
  authParams: (clientId: string, relayCallbackUrl: string, state: string) => URLSearchParams;
  tokenParams: (input: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  }) => URLSearchParams;
}> = {
  gdrive: {
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    remoteType: "drive",
    scope: "https://www.googleapis.com/auth/drive",
    authParams: (clientId, relayCallbackUrl, state) => {
      const params = new URLSearchParams();
      params.set("client_id", clientId);
      params.set("redirect_uri", relayCallbackUrl);
      params.set("response_type", "code");
      params.set("scope", "https://www.googleapis.com/auth/drive");
      params.set("access_type", "offline");
      params.set("prompt", "consent");
      params.set("state", state);
      return params;
    },
    tokenParams: ({ code, clientId, clientSecret, redirectUri }) => {
      const params = new URLSearchParams();
      params.set("code", code);
      params.set("client_id", clientId);
      params.set("client_secret", clientSecret);
      params.set("redirect_uri", redirectUri);
      params.set("grant_type", "authorization_code");
      return params;
    },
  },
  dropbox: {
    authUrl: "https://www.dropbox.com/oauth2/authorize",
    tokenUrl: "https://api.dropboxapi.com/oauth2/token",
    remoteType: "dropbox",
    authParams: (clientId, relayCallbackUrl, state) => {
      const params = new URLSearchParams();
      params.set("client_id", clientId);
      params.set("redirect_uri", relayCallbackUrl);
      params.set("response_type", "code");
      params.set("token_access_type", "offline");
      params.set("state", state);
      return params;
    },
    tokenParams: ({ code, clientId, clientSecret, redirectUri }) => {
      const params = new URLSearchParams();
      params.set("code", code);
      params.set("client_id", clientId);
      params.set("client_secret", clientSecret);
      params.set("redirect_uri", redirectUri);
      params.set("grant_type", "authorization_code");
      return params;
    },
  },
};

function toIsoNow(): string {
  return new Date().toISOString();
}

function encodeBase64Url(value: string): string {
  return Buffer.from(value, "utf-8").toString("base64url");
}

function decodeBase64Url(value: string): string {
  return Buffer.from(value, "base64url").toString("utf-8");
}

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing_env:${name}`);
  return value;
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value && value.length > 0 ? value : undefined;
}

function resolveRcloneRcUrl(): string {
  const raw = optionalEnv("RCLONE_RC_URL") ?? "http://127.0.0.1:5572";
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("invalid_rclone_rc_url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("invalid_rclone_rc_url");
  }
  parsed.pathname = parsed.pathname.replace(/\/$/, "");
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/$/, "");
}

function providerEnv(provider: OAuthProvider): { clientId: string; clientSecret: string } {
  if (provider === "gdrive") {
    return {
      clientId: requiredEnv("GDRIVE_CLIENT_ID"),
      clientSecret: requiredEnv("GDRIVE_CLIENT_SECRET"),
    };
  }
  return {
    clientId: requiredEnv("DROPBOX_CLIENT_ID"),
    clientSecret: requiredEnv("DROPBOX_CLIENT_SECRET"),
  };
}

function resolveGatewayBaseUrl(): string {
  const publicBase = optionalEnv("OPENCLAW_GATEWAY_PUBLIC_URL");
  const base = publicBase ?? requiredEnv("OPENCLAW_GATEWAY_URL");
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error(publicBase ? "invalid_gateway_public_url" : "invalid_gateway_url");
  }
  if (parsed.protocol !== "https:") {
    throw new Error(publicBase ? "invalid_gateway_public_url" : "invalid_gateway_url");
  }
  parsed.pathname = parsed.pathname.replace(/\/$/, "");
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/$/, "");
}

function relayCallbackUrl(): string {
  const url = requiredEnv("RELAY_CALLBACK_URL");
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") throw new Error("invalid_relay_callback_url");
  return parsed.toString();
}

function callbackReturnUrl(): string {
  return `${resolveGatewayBaseUrl()}/oauth/callback`;
}

function hmacHex(secret: string, message: string): string {
  return createHmac("sha256", secret).update(message).digest("hex");
}

function buildRelayState(params: { returnUrl: string; payload: string; sig: string }): string {
  return encodeBase64Url(JSON.stringify(params));
}

function parseRelayPayloadState(state: string): string {
  const decoded = parseJson<Record<string, unknown>>(decodeBase64Url(state));
  const payload = decoded.payload;
  if (typeof payload !== "string" || payload.length === 0) {
    throw new Error("invalid_state_payload");
  }
  return payload;
}

function makeRemoteName(provider: OAuthProvider, jobId?: string): string {
  const base = jobId ? `${provider}-job-${jobId}` : `${provider}-global`;
  const normalized = base
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const suffix = randomUUID().slice(0, 8);
  return `${normalized || provider}-${suffix}`;
}

function normalizeRemotePath(subPath?: string): string {
  if (!subPath) return "";
  return subPath.replaceAll("\\", "/").replace(/^\/+/, "");
}

function resolveLocalWorkspacePath(job: { workspaces?: Array<{ provider: string; uri: string }> }, subPath?: string): string {
  const localWorkspace = job.workspaces?.find((workspace) => workspace.provider === "local" && workspace.uri.trim().length > 0);
  if (!localWorkspace) throw new Error("local_workspace_required");
  const base = localWorkspace.uri;
  const relative = normalizeRemotePath(subPath);
  return relative ? path.join(base, relative) : base;
}

function rowToOAuthSession(row: Record<string, unknown>): OAuthSession {
  return {
    id: row.id as string,
    provider: row.provider as OAuthProvider,
    jobId: (row.jobId as string) || undefined,
    returnUrl: row.returnUrl as string,
    status: row.status as OAuthSessionStatus,
    remoteName: (row.remoteName as string) || undefined,
    error: (row.error as string) || undefined,
    createdAt: row.createdAt as string,
    completedAt: (row.completedAt as string) || undefined,
  };
}

function rowToWorkspaceRemote(row: Record<string, unknown>): WorkspaceRemote {
  return {
    id: row.id as string,
    jobId: (row.jobId as string) || undefined,
    remoteName: row.remoteName as string,
    provider: row.provider as OAuthProvider,
    label: (row.label as string) || undefined,
    createdAt: row.createdAt as string,
  };
}

function rowToSyncOperation(row: Record<string, unknown>): SyncOperation {
  const rcloneJobRaw = row.rcloneJobId;
  const rcloneJobId =
    typeof rcloneJobRaw === "number"
      ? rcloneJobRaw
      : typeof rcloneJobRaw === "string"
        ? Number.parseInt(rcloneJobRaw, 10)
        : undefined;

  return {
    id: row.id as string,
    jobId: row.jobId as string,
    remoteId: row.remoteId as string,
    direction: row.direction as SyncDirection,
    status: row.status as SyncOperationStatus,
    startedAt: row.startedAt as string,
    completedAt: (row.completedAt as string) || undefined,
    error: (row.error as string) || undefined,
    bytesTransferred:
      typeof row.bytesTransferred === "number"
        ? row.bytesTransferred
        : typeof row.bytesTransferred === "string"
          ? Number.parseInt(row.bytesTransferred, 10)
          : undefined,
    rcloneJobId: Number.isFinite(rcloneJobId) ? rcloneJobId : undefined,
  };
}

async function rcloneRc<T>(endpoint: string, payload: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${resolveRcloneRcUrl()}/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    const message =
      typeof body === "object" && body && "error" in body
        ? String((body as { error?: unknown }).error ?? "rclone_request_failed")
        : `rclone_http_${response.status}`;
    throw new Error(message);
  }

  return (body ?? {}) as T;
}

async function exchangeProviderToken(params: {
  provider: OAuthProvider;
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}): Promise<OAuthTokenResponse> {
  const provider = PROVIDERS[params.provider];
  const form = provider.tokenParams({
    code: params.code,
    clientId: params.clientId,
    clientSecret: params.clientSecret,
    redirectUri: params.redirectUri,
  });

  const response = await fetch(provider.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });

  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(String(body.error_description ?? body.error ?? `token_exchange_failed_${response.status}`));
  }

  const accessToken = body.access_token;
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new Error("token_exchange_missing_access_token");
  }

  return {
    access_token: accessToken,
    refresh_token: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
    expires_in: typeof body.expires_in === "number" ? body.expires_in : undefined,
    token_type: typeof body.token_type === "string" ? body.token_type : undefined,
    scope: typeof body.scope === "string" ? body.scope : undefined,
  };
}

function buildRcloneToken(token: OAuthTokenResponse): string {
  const expiry =
    typeof token.expires_in === "number" && token.expires_in > 0
      ? new Date(Date.now() + token.expires_in * 1000).toISOString()
      : undefined;

  return JSON.stringify({
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    token_type: token.token_type ?? "Bearer",
    expiry,
  });
}

async function createRcloneRemote(params: {
  remoteName: string;
  provider: OAuthProvider;
  tokenJson: string;
  clientId: string;
  clientSecret: string;
}): Promise<void> {
  const provider = PROVIDERS[params.provider];
  const payload: Record<string, unknown> = {
    name: params.remoteName,
    type: provider.remoteType,
    parameters: {
      client_id: params.clientId,
      client_secret: params.clientSecret,
      token: params.tokenJson,
      // Force non-interactive backend config path (no local auth webserver bind).
      config_is_local: false,
    },
  };

  if (params.provider === "gdrive") {
    (payload.parameters as Record<string, unknown>).scope = "drive";
  }

  await rcloneRc("config/create", payload);
}

function isRcloneMissingRemoteError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return message.includes("didn't find section in config file") || message.includes("not found");
}

async function deleteRcloneRemote(remoteName: string): Promise<void> {
  try {
    await rcloneRc("config/delete", { name: remoteName });
  } catch (error) {
    if (isRcloneMissingRemoteError(error)) return;
    throw error;
  }
}

function extractRcloneJobId(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const jobId =
    (payload as { jobid?: unknown }).jobid ??
    (payload as { jobId?: unknown }).jobId;

  if (typeof jobId === "number") return jobId;
  if (typeof jobId === "string") {
    const parsed = Number.parseInt(jobId, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function findBytesTransferred(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (!value || typeof value !== "object") return undefined;

  const direct = (value as { bytes?: unknown }).bytes;
  if (direct !== undefined) {
    const parsed = findBytesTransferred(direct);
    if (parsed !== undefined) return parsed;
  }

  for (const nested of Object.values(value as Record<string, unknown>)) {
    const parsed = findBytesTransferred(nested);
    if (parsed !== undefined) return parsed;
  }

  return undefined;
}

function htmlResponse(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <style>
      body { font-family: ui-sans-serif, system-ui, sans-serif; background: #fafafa; color: #111; margin: 0; }
      main { max-width: 560px; margin: 64px auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 12px; background: #fff; }
      h1 { margin: 0 0 8px; font-size: 20px; }
      p { margin: 0; color: #4b5563; line-height: 1.5; }
    </style>
  </head>
  <body>
    <main>
      <h1>${title}</h1>
      <p>${body}</p>
    </main>
  </body>
</html>`;
}

export function parseSyncError(error: unknown): string {
  if (!(error instanceof Error)) return "workspace_sync_failed";
  if (error.message.startsWith("missing_env:")) {
    return `Missing environment variable: ${error.message.split(":")[1] ?? "unknown"}`;
  }
  switch (error.message) {
    case "invalid_gateway_url":
      return "OPENCLAW_GATEWAY_URL must be a valid https URL.";
    case "invalid_gateway_public_url":
      return "OPENCLAW_GATEWAY_PUBLIC_URL must be a valid https URL.";
    case "invalid_relay_callback_url":
      return "RELAY_CALLBACK_URL must be a valid https URL.";
    case "invalid_rclone_rc_url":
      return "RCLONE_RC_URL must be a valid http(s) URL.";
    case "local_workspace_required":
      return "A local workspace is required for cloud sync.";
    case "invalid_state_payload":
      return "OAuth callback state was invalid.";
    case "remote_subpath_required":
      return "Please provide a remote folder path before syncing.";
    default:
      return error.message;
  }
}

export async function workspaceOAuthStart(params: {
  provider: OAuthProvider;
  jobId?: string;
}): Promise<{ authUrl: string; stateToken: string }> {
  if (!(params.provider in PROVIDERS)) {
    throw new Error("unsupported_provider");
  }

  const relaySecret = requiredEnv("RELAY_SECRET");
  const relayUrl = relayCallbackUrl();
  const returnUrl = callbackReturnUrl();
  const { clientId } = providerEnv(params.provider);

  const sessionId = randomUUID();
  const payload = sessionId;
  const sig = hmacHex(relaySecret, payload);
  const state = buildRelayState({ returnUrl, payload, sig });

  const provider = PROVIDERS[params.provider];
  const authParams = provider.authParams(clientId, relayUrl, state);
  const authUrl = `${provider.authUrl}?${authParams.toString()}`;

  const now = toIsoNow();
  const db = getDb();
  db.prepare(
    `INSERT INTO oauth_sessions (id, provider, jobId, returnUrl, status, createdAt)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(sessionId, params.provider, params.jobId ?? null, returnUrl, "pending", now);

  return { authUrl, stateToken: sessionId };
}

export async function workspaceOAuthStatus(params: { stateToken: string }): Promise<{
  status: OAuthSessionStatus | "not_found";
  remoteName?: string;
  error?: string;
}> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM oauth_sessions WHERE id = ?").get(params.stateToken) as Record<string, unknown> | undefined;
  if (!row) {
    return { status: "not_found" };
  }
  const session = rowToOAuthSession(row);
  return {
    status: session.status,
    remoteName: session.remoteName,
    error: session.error,
  };
}

export async function workspaceRemotesList(params: { jobId?: string }): Promise<WorkspaceRemote[]> {
  const db = getDb();
  const rows = (
    params.jobId
      ? db.prepare("SELECT * FROM workspace_remotes WHERE jobId = ? OR jobId IS NULL ORDER BY createdAt DESC").all(params.jobId)
      : db.prepare("SELECT * FROM workspace_remotes ORDER BY createdAt DESC").all()
  ) as Record<string, unknown>[];
  return rows.map(rowToWorkspaceRemote);
}

export async function workspaceRemotesDisconnect(params: {
  jobId?: string;
  remoteId: string;
  removeConfig?: boolean;
}): Promise<{ disconnected: true; remoteId: string; remoteName: string }> {
  const db = getDb();
  const remoteRow = db.prepare("SELECT * FROM workspace_remotes WHERE id = ?").get(params.remoteId) as Record<string, unknown> | undefined;
  if (!remoteRow) throw new Error("remote_not_found");

  const remote = rowToWorkspaceRemote(remoteRow);
  if (params.jobId && remote.jobId && remote.jobId !== params.jobId) {
    throw new Error("remote_job_mismatch");
  }

  if (params.removeConfig !== false) {
    await deleteRcloneRemote(remote.remoteName);
  }

  // Remove all mount points that reference this remote before deleting it
  db.prepare("DELETE FROM workspace_mount_points WHERE remoteId = ?").run(remote.id);
  db.prepare("DELETE FROM workspace_remotes WHERE id = ?").run(remote.id);

  return {
    disconnected: true,
    remoteId: remote.id,
    remoteName: remote.remoteName,
  };
}

export async function workspaceProvidersList(): Promise<Array<{ provider: OAuthProvider; configured: boolean }>> {
  return [
    {
      provider: "gdrive",
      configured: Boolean(optionalEnv("GDRIVE_CLIENT_ID") && optionalEnv("GDRIVE_CLIENT_SECRET")),
    },
    {
      provider: "dropbox",
      configured: Boolean(optionalEnv("DROPBOX_CLIENT_ID") && optionalEnv("DROPBOX_CLIENT_SECRET")),
    },
  ];
}

export async function workspaceRcloneStatus(): Promise<{ running: boolean; version?: string }> {
  try {
    const res = await rcloneRc<Record<string, unknown>>("core/version", {});
    const version = typeof res.version === "string" ? res.version : undefined;
    return { running: true, version };
  } catch {
    return { running: false };
  }
}

export async function handleWorkspaceOAuthCallback(params: {
  code?: string;
  error?: string;
  state?: string;
}): Promise<{ statusCode: number; html: string }> {
  const state = params.state;
  if (!state) {
    return {
      statusCode: 400,
      html: htmlResponse("Invalid callback", "Missing OAuth state. You can close this tab."),
    };
  }

  let sessionId: string;
  try {
    sessionId = parseRelayPayloadState(state);
  } catch {
    return {
      statusCode: 400,
      html: htmlResponse("Invalid callback", "State token is invalid. You can close this tab."),
    };
  }

  const db = getDb();
  const row = db.prepare("SELECT * FROM oauth_sessions WHERE id = ?").get(sessionId) as Record<string, unknown> | undefined;
  if (!row) {
    return {
      statusCode: 404,
      html: htmlResponse("Session not found", "This authorisation session was not found. You can close this tab."),
    };
  }

  const session = rowToOAuthSession(row);

  if (params.error) {
    db.prepare(
      "UPDATE oauth_sessions SET status = ?, error = ?, completedAt = ? WHERE id = ?",
    ).run("failed", params.error, toIsoNow(), session.id);
    return {
      statusCode: 200,
      html: htmlResponse("Access denied", "Authorisation was denied. You can close this tab."),
    };
  }

  if (!params.code) {
    db.prepare(
      "UPDATE oauth_sessions SET status = ?, error = ?, completedAt = ? WHERE id = ?",
    ).run("failed", "missing_code", toIsoNow(), session.id);
    return {
      statusCode: 400,
      html: htmlResponse("Invalid callback", "Missing authorisation code. You can close this tab."),
    };
  }

  try {
    const { clientId, clientSecret } = providerEnv(session.provider);
    const token = await exchangeProviderToken({
      provider: session.provider,
      code: params.code,
      clientId,
      clientSecret,
      redirectUri: relayCallbackUrl(),
    });

    const remoteName = makeRemoteName(session.provider, session.jobId);
    const tokenJson = buildRcloneToken(token);
    await createRcloneRemote({
      remoteName,
      provider: session.provider,
      tokenJson,
      clientId,
      clientSecret,
    });

    db.prepare(
      `INSERT INTO workspace_remotes (id, jobId, remoteName, provider, label, createdAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(randomUUID(), session.jobId ?? null, remoteName, session.provider, null, toIsoNow());

    db.prepare(
      "UPDATE oauth_sessions SET status = ?, remoteName = ?, completedAt = ?, error = NULL WHERE id = ?",
    ).run("complete", remoteName, toIsoNow(), session.id);

    return {
      statusCode: 200,
      html: htmlResponse("Connected", "Cloud storage is connected. You can close this tab."),
    };
  } catch (error) {
    db.prepare(
      "UPDATE oauth_sessions SET status = ?, error = ?, completedAt = ? WHERE id = ?",
    ).run("failed", parseSyncError(error), toIsoNow(), session.id);

    return {
      statusCode: 500,
      html: htmlResponse("Connection failed", "Failed to complete authorisation. You can close this tab."),
    };
  }
}

export async function workspaceSync(params: {
  jobId: string;
  remoteId: string;
  direction: SyncDirection;
  subPath?: string;
}): Promise<{ operationId: string }> {
  const job = await getJob(params.jobId);
  if (!job) throw new Error("job_not_found");

  const db = getDb();
  const remoteRow = db.prepare("SELECT * FROM workspace_remotes WHERE id = ?").get(params.remoteId) as Record<string, unknown> | undefined;
  if (!remoteRow) throw new Error("remote_not_found");
  const remote = rowToWorkspaceRemote(remoteRow);

  if (remote.jobId && remote.jobId !== params.jobId) {
    throw new Error("remote_job_mismatch");
  }

  if (!params.subPath || params.subPath.trim().length === 0) {
    throw new Error("remote_subpath_required");
  }

  const localPath = resolveLocalWorkspacePath(job, params.subPath);
  const remotePath = `${remote.remoteName}:${normalizeRemotePath(params.subPath)}`;

  const operationId = randomUUID();
  const startedAt = toIsoNow();

  db.prepare(
    `INSERT INTO sync_operations (id, jobId, remoteId, direction, status, startedAt)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(operationId, params.jobId, params.remoteId, params.direction, "running", startedAt);

  let endpoint = "sync/sync";
  const payload: Record<string, unknown> = { _async: true };
  if (params.direction === "bisync") {
    // rclone RC sync/bisync uses path1/path2 (not srcFs/dstFs)
    endpoint = "sync/bisync";
    payload.path1 = localPath;
    payload.path2 = remotePath;
    payload.createEmptySrcDirs = true;
    payload.force = true;
  } else if (params.direction === "push") {
    payload.srcFs = localPath;
    payload.dstFs = remotePath;
  } else {
    payload.srcFs = remotePath;
    payload.dstFs = localPath;
  }

  try {
    const rc = await rcloneRc<Record<string, unknown>>(endpoint, payload);
    const rcloneJobId = extractRcloneJobId(rc);
    db.prepare("UPDATE sync_operations SET rcloneJobId = ? WHERE id = ?").run(rcloneJobId ?? null, operationId);
    return { operationId };
  } catch (error) {
    db.prepare(
      "UPDATE sync_operations SET status = ?, error = ?, completedAt = ? WHERE id = ?",
    ).run("failed", parseSyncError(error), toIsoNow(), operationId);
    throw error;
  }
}

// Sync a named-workspace mount point directly (no job context needed).
export async function workspaceSyncMount(params: {
  workspaceId: string;
  localBasePath: string;  // workspace.localPath
  remoteId: string;
  mountId?: string;       // workspace_mount_points.id -- recorded so callers can
                          // tell "this mount has never finished a successful sync"
                          // and force --resync on the first attempt.
  remotePath: string;     // mount.remotePath  (cloud folder)
  localSubPath: string;   // mount.localSubPath (workspace sub-folder, may be "")
  direction: SyncDirection;
  resync?: boolean;       // pass true to force bisync --resync (first-run initialisation)
}): Promise<{ operationId: string }> {
  const db = getDb();
  const remoteRow = db.prepare("SELECT * FROM workspace_remotes WHERE id = ?").get(params.remoteId) as Record<string, unknown> | undefined;
  if (!remoteRow) throw new Error("remote_not_found");
  const remote = rowToWorkspaceRemote(remoteRow);

  const cleanLocal = normalizeRemotePath(params.localSubPath);
  const localPath = cleanLocal ? path.join(params.localBasePath, cleanLocal) : params.localBasePath;
  const cleanRemote = normalizeRemotePath(params.remotePath);
  const remoteFsPath = `${remote.remoteName}:${cleanRemote}`;

  const operationId = randomUUID();
  const startedAt = toIsoNow();

  db.prepare(
    `INSERT INTO sync_operations (id, jobId, remoteId, mountId, direction, status, startedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(operationId, params.workspaceId, params.remoteId, params.mountId ?? null, params.direction, "running", startedAt);

  let endpoint = "sync/sync";
  const payload: Record<string, unknown> = { _async: true };
  if (params.direction === "bisync") {
    // rclone RC sync/bisync uses path1/path2 (not srcFs/dstFs)
    endpoint = "sync/bisync";
    payload.path1 = localPath;
    payload.path2 = remoteFsPath;
    payload.createEmptySrcDirs = true;
    payload.force = true;
    if (params.resync) payload.resync = true;
  } else if (params.direction === "push") {
    payload.srcFs = localPath;
    payload.dstFs = remoteFsPath;
  } else {
    payload.srcFs = remoteFsPath;
    payload.dstFs = localPath;
  }

  try {
    const rc = await rcloneRc<Record<string, unknown>>(endpoint, payload);
    const rcloneJobId = extractRcloneJobId(rc);
    db.prepare("UPDATE sync_operations SET rcloneJobId = ? WHERE id = ?").run(rcloneJobId ?? null, operationId);
    return { operationId };
  } catch (error) {
    db.prepare(
      "UPDATE sync_operations SET status = ?, error = ?, completedAt = ? WHERE id = ?",
    ).run("failed", parseSyncError(error), toIsoNow(), operationId);
    throw error;
  }
}

// Has this mount point ever recorded a successful sync? Bisync's first run
// always needs --resync, so callers consult this to decide whether to force it.
export function workspaceMountHasSuccessfulSync(mountId: string): boolean {
  const db = getDb();
  const row = db
    .prepare("SELECT 1 AS hit FROM sync_operations WHERE mountId = ? AND status = 'done' LIMIT 1")
    .get(mountId) as { hit?: number } | undefined;
  return Boolean(row?.hit);
}

export async function workspaceSyncStatus(params: { operationId: string }): Promise<SyncOperation | null> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM sync_operations WHERE id = ?").get(params.operationId) as Record<string, unknown> | undefined;
  return row ? rowToSyncOperation(row) : null;
}

export async function pollRunningSyncOperations(logger?: Logger): Promise<void> {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM sync_operations WHERE status = 'running'").all() as Record<string, unknown>[];
  if (rows.length === 0) return;

  for (const row of rows) {
    const operation = rowToSyncOperation(row);
    if (!operation.rcloneJobId && operation.rcloneJobId !== 0) continue;

    try {
      const status = await rcloneRc<RcloneJobStatus>("job/status", { jobid: operation.rcloneJobId });
      if (!status.finished) continue;

      const success = status.success !== false && !status.error;
      const bytes = findBytesTransferred(status.output);
      db.prepare(
        "UPDATE sync_operations SET status = ?, completedAt = ?, error = ?, bytesTransferred = ? WHERE id = ?",
      ).run(
        success ? "done" : "failed",
        toIsoNow(),
        success ? null : String(status.error ?? "sync_failed"),
        bytes ?? null,
        operation.id,
      );
    } catch (error) {
      // rclone evicts finished jobs from in-memory state, so subsequent
      // `core/job/status` calls return "job not found". Previously we just
      // warned and left the row stuck on `running` forever -- which blocked
      // the auto-resync retry in `workspaceSyncAll` from ever firing.
      // Treat job-not-found as a terminal failure with a recognisable error
      // string so the next sync attempt can decide what to do.
      const message = parseSyncError(error);
      if (/job not found/i.test(message)) {
        db.prepare(
          "UPDATE sync_operations SET status = ?, completedAt = ?, error = ? WHERE id = ?",
        ).run("failed", toIsoNow(), "rclone_job_evicted_before_completion", operation.id);
        continue;
      }
      logger?.warn?.(`[workspace-sync] poll failed for operation ${operation.id}: ${message}`);
    }
  }
}

export async function workspaceRemoteListDir(params: {
  remoteName: string;
  path?: string;
}): Promise<Array<{ name: string; path: string }>> {
  const { remoteName, path } = params;
  const remotePath = path ? path.replace(/^\/+|\/+$/g, "") : "";
  const fsPath = remotePath ? `${remoteName}:${remotePath}` : `${remoteName}:`;
  const result = await rcloneRc<{ list?: Array<Record<string, unknown>> }>("operations/list", {
    fs: fsPath,
    remote: "",
    opt: { dirsOnly: true, noModTime: true, noMimeType: true },
  });
  return (result.list ?? [])
    .filter((item) => item.IsDir)
    .map((item) => ({
      name: item.Name as string,
      path: remotePath ? `${remotePath}/${item.Name as string}` : item.Name as string,
    }));
}

export async function workspaceRemoteMkdir(params: {
  remoteName: string;
  path: string;
}): Promise<void> {
  const { remoteName, path } = params;
  const cleanPath = path.replace(/^\/+|\/+$/g, "");
  await rcloneRc("operations/mkdir", { fs: `${remoteName}:`, remote: cleanPath });
}
