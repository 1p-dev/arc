import { bufferedExpiry } from "../oauth-refresh-exchange.js";
import { COPILOT_OAUTH_CLIENT_ID, errorClassOf, isHeaderSafeToken } from "./github-copilot-api.js";

/**
 * GitHub's device flow for Arc's OAuth App ("Sign in with GitHub" for GitHub Copilot; GitHub's docs, "Authorizing OAuth
 * apps", device flow, read 22 Nov 2026). Arc asks GitHub for a device code and a user code; the person enters the user
 * code at github.com/login/device and approves Arc; Arc polls GitHub's token endpoint no faster than GitHub allows,
 * five seconds slower after each `slow_down`, until it answers a token, a refusal or the code's expiry. The app's user
 * access tokens expire after eight hours and come with a refresh token good for six months; refreshing needs no client
 * secret for a device-flow token, and gives a new refresh token each time, the old one then refused
 * (`refreshCopilotUserToken`).
 *
 * The device code is the secret of the flow: it never leaves the gateway, and a caller names a sign-in only by its own
 * session id (`auth-profiles/copilot-device-sign-in.ts`). Nothing here logs or returns a token in an error: a failure
 * is named by GitHub's error code, an HTTP status or an error's class.
 */

export const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
export const GITHUB_OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";
/** The one page GitHub sends a person to with a user code: a reply naming another is refused, never shown. */
export const GITHUB_DEVICE_VERIFICATION_URL = "https://github.com/login/device";
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

const TIMEOUT_MS = 15_000;
/**
 * How long before GitHub's expiry a token of Arc's app is taken as expired, so a request never goes out on one in its
 * last seconds: the same for the first sign-in and every refresh (`github-copilot-user-token-refresh.ts`).
 */
export const COPILOT_TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;
/** GitHub's slow_down adds five seconds to the interval. */
export const SLOW_DOWN_STEP_MS = 5_000;
const MIN_INTERVAL_MS = 5_000;
const MAX_INTERVAL_MS = 60_000;
/** GitHub's codes live fifteen minutes; a reply asking for longer is held to that. */
const MAX_EXPIRES_MS = 15 * 60_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export type CopilotDeviceCode = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresInMs: number;
  intervalMs: number;
};

export type CopilotDeviceCodeRequest = { ok: true; code: CopilotDeviceCode } | { ok: false; message: string };

function form(fields: Record<string, string>): URLSearchParams {
  return new URLSearchParams(fields);
}

async function postForm(
  url: string,
  fields: Record<string, string>,
  fetchFn: typeof fetch,
): Promise<{ status: number; body: Record<string, unknown> | undefined } | { error: string }> {
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: form(fields),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = record(await response.json().catch(() => undefined));
    return { status: response.status, body };
  } catch (error) {
    return { error: errorClassOf(error) };
  }
}

/** A user code as GitHub writes them: eight letters or digits with a hyphen in the middle. */
function isUserCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(value);
}

/** Asks GitHub for a device code for Arc's app. Never throws. */
export async function requestCopilotDeviceCode(
  deps: { fetchFn?: typeof fetch } = {},
): Promise<CopilotDeviceCodeRequest> {
  const answer = await postForm(GITHUB_DEVICE_CODE_URL, { client_id: COPILOT_OAUTH_CLIENT_ID }, deps.fetchFn ?? fetch);
  if ("error" in answer) {
    return { ok: false, message: `GitHub could not be reached (${answer.error})` };
  }
  const body = answer.body;
  if (answer.status !== 200 || !body) {
    const code = typeof body?.error === "string" ? body.error : `HTTP ${answer.status}`;
    return { ok: false, message: `GitHub did not start a sign-in (${code})` };
  }
  const deviceCode = typeof body.device_code === "string" ? body.device_code.trim() : "";
  const verificationUri = typeof body.verification_uri === "string" ? body.verification_uri.trim() : "";
  if (!deviceCode || !isHeaderSafeToken(deviceCode) || !isUserCode(body.user_code)) {
    return { ok: false, message: "GitHub's answer was not a sign-in code" };
  }
  if (verificationUri !== GITHUB_DEVICE_VERIFICATION_URL) {
    return { ok: false, message: "GitHub's answer named a page other than github.com/login/device" };
  }
  const expiresIn =
    typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in * 1000 : MAX_EXPIRES_MS;
  const interval = typeof body.interval === "number" && body.interval > 0 ? body.interval * 1000 : MIN_INTERVAL_MS;
  return {
    ok: true,
    code: {
      deviceCode,
      userCode: body.user_code,
      verificationUri,
      expiresInMs: Math.min(expiresIn, MAX_EXPIRES_MS),
      intervalMs: Math.min(Math.max(interval, MIN_INTERVAL_MS), MAX_INTERVAL_MS),
    },
  };
}

export type CopilotUserTokens = {
  access: string;
  refresh: string;
  /** When the access token expires, in ms since the epoch. */
  expires: number;
};

export type CopilotDeviceTokenPoll =
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "done"; tokens: CopilotUserTokens } // secret-scan-ok: runtime value, no literal
  /** The person said no, the code expired, or GitHub refused the flow: a new sign-in is needed. */
  | { status: "denied" | "expired" | "failed"; code: string };

/** A token answer's fields, or undefined when it is not a whole, usable answer. */
function readTokens(body: Record<string, unknown>, now: number): CopilotUserTokens | undefined {
  const access = typeof body.access_token === "string" ? body.access_token.trim() : "";
  const refresh = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
  const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : undefined;
  if (!access || !refresh || !expiresIn || !isHeaderSafeToken(access) || !isHeaderSafeToken(refresh)) {
    return undefined;
  }
  return {
    access,
    refresh, // secret-scan-ok: runtime value, no literal
    expires: bufferedExpiry({
      expiresAtMs: now + expiresIn * 1000,
      now,
      bufferMs: COPILOT_TOKEN_EXPIRY_BUFFER_MS,
      failure: { label: "GitHub Copilot", consumed: false },
    }),
  };
}

/** Asks GitHub once whether the person has approved the sign-in. Never throws. */
export async function pollCopilotDeviceToken(params: {
  deviceCode: string;
  fetchFn?: typeof fetch;
  now?: () => number;
}): Promise<CopilotDeviceTokenPoll> {
  const answer = await postForm(
    GITHUB_OAUTH_TOKEN_URL,
    { client_id: COPILOT_OAUTH_CLIENT_ID, device_code: params.deviceCode, grant_type: DEVICE_GRANT_TYPE },
    params.fetchFn ?? fetch,
  );
  if ("error" in answer) {
    // Could not ask: try again at the next interval.
    return { status: "pending" };
  }
  const body = answer.body ?? {};
  const error = typeof body.error === "string" ? body.error : undefined;
  if (error === "authorization_pending") {
    return { status: "pending" };
  }
  if (error === "slow_down") {
    return { status: "slow_down" };
  }
  if (error === "access_denied") {
    return { status: "denied", code: error };
  }
  if (error === "expired_token" || error === "token_expired") {
    return { status: "expired", code: error };
  }
  if (error) {
    // incorrect_device_code, incorrect_client_credentials, device_flow_disabled, unsupported_grant_type, ...
    return { status: "failed", code: error };
  }
  const tokens = answer.status === 200 ? readTokens(body, (params.now ?? Date.now)()) : undefined; // secret-scan-ok: runtime value, no literal
  if (tokens) {
    return { status: "done", tokens };
  }
  // Arc's app is set to expire its tokens, so each comes with a refresh token; one without would end the account in
  // eight hours with no way on, and a token that never expires means the app's setting changed.
  const noRefresh = answer.status === 200 && typeof body.access_token === "string" && !body.refresh_token;
  return { status: "failed", code: noRefresh ? "no_refresh_token" : `incomplete_answer_${answer.status}` };
}
