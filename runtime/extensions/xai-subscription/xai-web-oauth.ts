import crypto from "node:crypto";
import {
  exchangeNetworkCode,
  OAUTH_EXCHANGE_TIMEOUT_MS,
  readOAuthErrorCode,
  XAI_OAUTH_REFERRER,
  type ProviderWebOAuth,
  type ProviderWebOAuthCallbackContext,
  type ProviderWebOAuthCallbackResult,
  type ProviderWebOAuthStartResult,
} from "player-one/plugin-sdk/provider-sign-in";

export const XAI_OAUTH_ISSUER = "https://auth.x.ai";
// xAI OAuth constants. xAI publishes its authorize/token endpoints via an OIDC
// discovery document, so we fetch those at flow start rather than hardcoding
// them. The client id + scopes are xAI's shared Grok CLI client. The
// loopback redirect (127.0.0.1:56121) intentionally has no listener in this
// flow -- the page fails to load and the user copies the URL from the address
// bar, exactly like the OpenAI Codex flow.
export const XAI_OAUTH_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
export const XAI_OAUTH_DISCOVERY_URL = `${XAI_OAUTH_ISSUER}/.well-known/openid-configuration`;
const XAI_OAUTH_SCOPE = "openid profile email offline_access grok-cli:access api:access";
export const XAI_OAUTH_REDIRECT_URI = "http://127.0.0.1:56121/callback";
const XAI_OAUTH_FETCH_TIMEOUT_MS = 30 * 1000;

/** Generate a hex PKCE verifier + S256 challenge (xAI's CLI convention). */
function generateHexPKCE(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("hex");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** Reject discovery endpoints that aren't on an x.ai host (anti-hijack). */
export function requireTrustedXaiEndpoint(endpoint: string, label: string): string {
  try {
    const u = new URL(endpoint);
    if (u.protocol === "https:" && (u.hostname === "x.ai" || u.hostname.endsWith(".x.ai"))) {
      return endpoint;
    }
  } catch {
    /* fall through to throw */
  }
  throw new Error(`xAI OAuth discovery returned untrusted ${label}`);
}

/** Fetch xAI's OIDC authorize + token endpoints from its discovery document. */
async function fetchXaiOAuthDiscovery(): Promise<{
  authorizationEndpoint: string;
  tokenEndpoint: string;
}> {
  const res = await fetch(XAI_OAUTH_DISCOVERY_URL, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(XAI_OAUTH_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`xAI OAuth discovery failed (HTTP ${res.status})`);
  }
  const json = (await res.json()) as { authorization_endpoint?: unknown; token_endpoint?: unknown };
  if (typeof json.authorization_endpoint !== "string" || typeof json.token_endpoint !== "string") {
    throw new Error("xAI OAuth discovery response is missing endpoints");
  }
  return {
    authorizationEndpoint: requireTrustedXaiEndpoint(json.authorization_endpoint, "authorization endpoint"),
    tokenEndpoint: requireTrustedXaiEndpoint(json.token_endpoint, "token endpoint"),
  };
}

/** Build xAI's authorize URL with PKCE (challenge re-validated at exchange). */
function buildXaiAuthorizeUrl(params: {
  authorizationEndpoint: string;
  state: string;
  nonce: string;
  challenge: string;
}): string {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", XAI_OAUTH_CLIENT_ID);
  url.searchParams.set("redirect_uri", XAI_OAUTH_REDIRECT_URI);
  url.searchParams.set("scope", XAI_OAUTH_SCOPE);
  url.searchParams.set("state", params.state);
  url.searchParams.set("nonce", params.nonce);
  url.searchParams.set("code_challenge", params.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("plan", "generic");
  url.searchParams.set("referrer", XAI_OAUTH_REFERRER);
  return url.toString();
}

export async function startXaiWebOAuth(): Promise<ProviderWebOAuthStartResult> {
  try {
    const { verifier, challenge } = generateHexPKCE();
    const state = crypto.randomBytes(32).toString("hex");
    const nonce = crypto.randomBytes(16).toString("hex");
    const discovery = await fetchXaiOAuthDiscovery();
    const authUrl = buildXaiAuthorizeUrl({
      authorizationEndpoint: discovery.authorizationEndpoint,
      state,
      nonce,
      challenge,
    });
    // xAI displays an authorization code after sign-in (like Anthropic),
    // so use the "code" flow: the user copies a code, not a redirect URL.
    return {
      ok: true,
      authUrl,
      flowType: "code",
      session: {
        verifier,
        state,
        challenge,
        tokenEndpoint: discovery.tokenEndpoint,
      },
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Could not start the xAI sign-in: ${reason}. Try again in a moment.`,
    };
  }
}

export async function callbackXaiWebOAuth(
  ctx: ProviderWebOAuthCallbackContext,
): Promise<ProviderWebOAuthCallbackResult> {
  // xAI shows an authorization code after sign-in (like Anthropic). Accept
  // either the raw code or a full URL containing ?code=... (redirect variant).
  // The callback page may append a URL fragment -- strip it first.
  let code = ctx.callbackValue.split("#")[0].trim();
  try {
    const asUrl = new URL(code);
    const urlError = asUrl.searchParams.get("error");
    if (urlError) {
      return {
        ok: false,
        code: "provider_error",
        error: `xAI auth error: ${urlError}`,
        consumeSession: true,
      };
    }
    const returnedState = asUrl.searchParams.get("state");
    if (returnedState && returnedState !== ctx.session.state) {
      return {
        ok: false,
        code: "state_mismatch",
        error: "State mismatch. Please start the flow again.",
        consumeSession: true,
      };
    }
    const urlCode = asUrl.searchParams.get("code");
    if (urlCode) {
      code = urlCode;
    }
  } catch {
    // Not a URL -- treat the whole string as the authorization code.
  }

  if (!code) {
    return {
      ok: false,
      code: "missing_input",
      error: "No authorization code provided.",
    };
  }
  if (!ctx.session.tokenEndpoint || !ctx.session.challenge) {
    return {
      ok: false,
      code: "session_expired",
      error: "This xAI sign-in is missing what it needs to finish. Start the sign-in again.",
      consumeSession: true,
    };
  }

  // Exchange code for tokens. xAI re-validates the PKCE challenge here, so we
  // send both the verifier and the original challenge for this client.
  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(ctx.session.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: XAI_OAUTH_REDIRECT_URI,
        client_id: XAI_OAUTH_CLIENT_ID,
        code_verifier: ctx.session.verifier,
        code_challenge: ctx.session.challenge,
        code_challenge_method: "S256",
      }),
      signal: AbortSignal.timeout(OAUTH_EXCHANGE_TIMEOUT_MS),
    });
  } catch (err) {
    return {
      ok: false,
      code: "exchange_unreachable",
      consumeSession: false,
      exchangeError: {
        kind: "unreachable",
        networkCode: exchangeNetworkCode(err),
        cause: err,
      },
    };
  }

  if (!tokenResponse.ok) {
    const oauthCode = (await readOAuthErrorCode(tokenResponse)) ?? "provider_rejected";
    ctx.log.error(`xAI token exchange failed provider=xai status=${tokenResponse.status} code=${oauthCode}`);
    return {
      ok: false,
      code: "exchange_rejected",
      consumeSession: false,
      exchangeError: {
        kind: "rejected",
        status: tokenResponse.status,
        ...(oauthCode !== "provider_rejected" ? { oauthErrorCode: oauthCode } : {}),
      },
    };
  }

  const tokenJson = (await tokenResponse.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };

  if (!tokenJson.access_token || !tokenJson.refresh_token) {
    return {
      ok: false,
      code: "incomplete_tokens",
      consumeSession: false,
      exchangeError: { kind: "incomplete_tokens" },
    };
  }

  return {
    ok: true,
    credential: {
      access: tokenJson.access_token,
      refresh: tokenJson.refresh_token,
      expires: Date.now() + (tokenJson.expires_in ?? 3600) * 1000,
      clientId: XAI_OAUTH_CLIENT_ID,
    },
    replaceAccountMetadata: true,
  };
}

export const xaiWebOAuth: ProviderWebOAuth = {
  start: startXaiWebOAuth,
  callback: callbackXaiWebOAuth,
};
