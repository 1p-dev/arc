import { createHash, createPrivateKey, createSign } from "node:crypto";
import fs from "node:fs/promises";

/**
 * Firebase Cloud Messaging, HTTP v1, straight to Google.
 *
 * The Android half of the phone apps' notifications when this instance holds
 * the Firebase service account itself. It mirrors how the APNs key is held
 * (`push-apns.ts`): the credential comes from the environment, inline or as a
 * path to a file, and nothing is read from the config file. A hosted instance
 * holds no Google key and goes through the relay instead (`push-fcm.relay.ts`).
 *
 * No dependency: the service account signs a short JWT with `node:crypto`,
 * Google's token endpoint trades it for an access token good for an hour, and
 * the send is one POST. The access token is kept until a minute before it
 * lapses, and concurrent sends share one trade.
 */

export type FcmServiceAccount = {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
};

export type FcmServiceAccountResolution = { ok: true; value: FcmServiceAccount } | { ok: false; error: string };

const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const FCM_API_ORIGIN = "https://fcm.googleapis.com";
const ASSERTION_LIFETIME_SEC = 3600;
/** A token this close to its end is traded again, so a send never carries one that lapses in flight. */
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_FCM_TIMEOUT_MS = 10_000;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A service-account JSON as Firebase issues it, reduced to the four fields a send needs. */
export function parseFcmServiceAccount(raw: string): FcmServiceAccountResolution {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "FCM service account is not JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "FCM service account is not a JSON object" };
  }
  const account = parsed as Record<string, unknown>;
  const projectId = text(account.project_id);
  const clientEmail = text(account.client_email);
  // An inline environment value often carries the key's line breaks escaped.
  const privateKey = text(account.private_key).replace(/\\n/g, "\n"); // secret-scan-ok: the caller's value passed on, no literal
  const tokenUri = text(account.token_uri) || DEFAULT_TOKEN_URI;
  if (!projectId || !clientEmail || !privateKey) {
    return { ok: false, error: "FCM service account needs project_id, client_email and private_key" };
  }
  // The signed assertion is posted here, so it is never sent in the clear.
  if (!tokenUri.startsWith("https://")) {
    return { ok: false, error: "FCM service account token_uri must be https" };
  }
  return { ok: true, value: { projectId, clientEmail, privateKey, tokenUri } };
}

export async function resolveFcmServiceAccountFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<FcmServiceAccountResolution> {
  const inline = text(env.PLAYER_ONE_FCM_SERVICE_ACCOUNT_JSON);
  if (inline) {
    return parseFcmServiceAccount(inline);
  }
  const filePath = text(env.PLAYER_ONE_FCM_SERVICE_ACCOUNT_PATH);
  if (!filePath) {
    return {
      ok: false,
      error:
        "FCM service account missing: set PLAYER_ONE_FCM_SERVICE_ACCOUNT_JSON or PLAYER_ONE_FCM_SERVICE_ACCOUNT_PATH",
    };
  }
  try {
    return parseFcmServiceAccount(await fs.readFile(filePath, "utf8"));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `failed reading PLAYER_ONE_FCM_SERVICE_ACCOUNT_PATH (${filePath}): ${message}` };
  }
}

function base64UrlJson(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** The RS256 assertion Google's token endpoint takes from a service account (RFC 7523). */
export function signFcmAssertion(account: FcmServiceAccount, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000);
  const header = base64UrlJson({ alg: "RS256", typ: "JWT" });
  const claims = base64UrlJson({
    iss: account.clientEmail,
    scope: FCM_SCOPE,
    aud: account.tokenUri,
    iat,
    exp: iat + ASSERTION_LIFETIME_SEC,
  });
  const signingInput = `${header}.${claims}`;
  const signature = createSign("RSA-SHA256").update(signingInput).sign(createPrivateKey(account.privateKey));
  return `${signingInput}.${signature.toString("base64url")}`;
}

export type FcmAccessTokenSource = (account: FcmServiceAccount) => Promise<string>;

type CachedAccessToken = { cacheKey: string; token: string; expiresAtMs: number };

function cacheKeyOf(account: FcmServiceAccount): string {
  const keyHash = createHash("sha256").update(account.privateKey).digest("hex");
  return `${account.projectId}:${account.clientEmail}:${keyHash}`;
}

async function tradeAssertion(account: FcmServiceAccount, nowMs: number, fetchImpl: typeof fetch) {
  const response = await fetchImpl(account.tokenUri, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: signFcmAssertion(account, nowMs),
    }).toString(),
    signal: AbortSignal.timeout(DEFAULT_FCM_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const token = text(body?.access_token); // secret-scan-ok: the caller's value passed on, no literal
  if (!response.ok || !token) {
    // Google's `error` is a short code (`invalid_grant`); the description can name the account, so it stays out.
    throw new Error(`FCM token endpoint refused: status=${response.status} error=${text(body?.error) || "unknown"}`);
  }
  const expiresInSec = typeof body?.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600;
  return { cacheKey: cacheKeyOf(account), token, expiresAtMs: nowMs + expiresInSec * 1000 };
}

/**
 * An access token for the account, traded once and reused until a minute
 * before it lapses. A failed trade is not kept: the next send tries again.
 */
export function createFcmAccessTokenSource(
  deps: { fetchImpl?: typeof fetch; now?: () => number } = {},
): FcmAccessTokenSource {
  const now = deps.now ?? Date.now;
  let cached: CachedAccessToken | null = null;
  let pending: { cacheKey: string; promise: Promise<CachedAccessToken> } | null = null;
  return async (account) => {
    const cacheKey = cacheKeyOf(account);
    const nowMs = now();
    if (cached && cached.cacheKey === cacheKey && nowMs < cached.expiresAtMs - ACCESS_TOKEN_REFRESH_MARGIN_MS) {
      return cached.token;
    }
    if (!pending || pending.cacheKey !== cacheKey) {
      const promise = tradeAssertion(account, nowMs, deps.fetchImpl ?? fetch).finally(() => {
        pending = null;
      });
      pending = { cacheKey, promise };
    }
    cached = await pending.promise;
    return cached.token;
  };
}

export type FcmSendResult = {
  ok: boolean;
  status: number;
  /** Google's `errorCode` (`UNREGISTERED`, `QUOTA_EXCEEDED`), else its `status` (`NOT_FOUND`). */
  reason?: string;
  /** The message's name as Google returned it, on success. */
  messageName?: string;
};

/** Google's own word for why a send failed, from the v1 error body. */
function readFcmErrorReason(body: Record<string, unknown> | null): string | undefined {
  const error = body?.error;
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const { details, status } = error as { details?: unknown; status?: unknown };
  if (Array.isArray(details)) {
    for (const detail of details) {
      const code = text((detail as { errorCode?: unknown } | null)?.errorCode);
      if (code) {
        return code;
      }
    }
  }
  return text(status) || undefined;
}

/**
 * Whether Google says the token is gone for good: the app was uninstalled or
 * its token replaced. `UNREGISTERED` is the code and 404 its status; either
 * one drops the registration.
 */
export function isFcmTokenGone(result: { status: number; reason?: string }): boolean {
  return result.reason === "UNREGISTERED" || result.status === 404;
}

/** One HTTP v1 send. `message` is the whole `message` object, token included. */
export async function sendFcmMessage(params: {
  account: FcmServiceAccount;
  accessToken: string;
  message: object;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<FcmSendResult> {
  const url = `${FCM_API_ORIGIN}/v1/projects/${encodeURIComponent(params.account.projectId)}/messages:send`;
  const response = await (params.fetchImpl ?? fetch)(url, {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${params.accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({ message: params.message }),
    signal: AbortSignal.timeout(params.timeoutMs ?? DEFAULT_FCM_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.ok) {
    return { ok: true, status: response.status, messageName: text(body?.name) || undefined };
  }
  return { ok: false, status: response.status, reason: readFcmErrorReason(body) };
}
