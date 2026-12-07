import crypto from "node:crypto";
import {
  exchangeNetworkCode,
  OAUTH_EXCHANGE_TIMEOUT_MS,
  readOAuthErrorCode,
  type ProviderWebOAuth,
  type ProviderWebOAuthCallbackContext,
  type ProviderWebOAuthCallbackResult,
  type ProviderWebOAuthStartResult,
} from "player-one/plugin-sdk/provider-sign-in";
import { OPENAI_CODEX_PUBLIC_CLIENT_ID, OPENAI_CODEX_TOKEN_ENDPOINT } from "./codex-oauth-refresh.js";

// OpenAI Codex OAuth constants (public, from @earendil-works/pi-ai).
export const OPENAI_CLIENT_ID = OPENAI_CODEX_PUBLIC_CLIENT_ID;
export const OPENAI_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
export const OPENAI_REDIRECT_URI = "http://localhost:1455/auth/callback";
export const OPENAI_SCOPE = "openid profile email offline_access";

function generatePKCE(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function startOpenAICodexWebOAuth(): ProviderWebOAuthStartResult {
  const { verifier, challenge } = generatePKCE();
  const state = crypto.randomBytes(16).toString("hex");
  const url = new URL(OPENAI_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", OPENAI_CLIENT_ID);
  url.searchParams.set("redirect_uri", OPENAI_REDIRECT_URI);
  url.searchParams.set("scope", OPENAI_SCOPE);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("id_token_add_organizations", "true");
  url.searchParams.set("codex_cli_simplified_flow", "true");
  url.searchParams.set("originator", "pi");
  return {
    ok: true,
    authUrl: url.toString(),
    flowType: "redirect", // user pastes the redirect URL
    session: { verifier, state },
  };
}

/** OpenAI Codex OAuth callback -- user pastes the full redirect URL. */
export async function callbackOpenAICodexWebOAuth(
  ctx: ProviderWebOAuthCallbackContext,
): Promise<ProviderWebOAuthCallbackResult> {
  let parsed: URL;
  try {
    parsed = new URL(ctx.callbackValue);
  } catch {
    return {
      ok: false,
      code: "missing_input",
      error: "Invalid URL. Paste the full URL from your browser address bar.",
    };
  }

  const code = parsed.searchParams.get("code");
  const error = parsed.searchParams.get("error");
  const returnedState = parsed.searchParams.get("state");

  if (error) {
    return {
      ok: false,
      code: "provider_error",
      error: `OpenAI auth error: ${error}`,
      consumeSession: true,
    };
  }
  if (!code) {
    return {
      ok: false,
      code: "missing_input",
      error: "No authorization code found in the URL.",
    };
  }
  if (returnedState && returnedState !== ctx.session.state) {
    return {
      ok: false,
      code: "state_mismatch",
      error: "State mismatch. Please start the flow again.",
      consumeSession: true,
    };
  }

  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(OPENAI_CODEX_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: OPENAI_CLIENT_ID,
        code,
        code_verifier: ctx.session.verifier,
        redirect_uri: OPENAI_REDIRECT_URI,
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
    ctx.log.error(
      `OpenAI token exchange failed provider=openai-codex status=${tokenResponse.status} code=${oauthCode}`,
    );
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
    /** OIDC id_token JWT -- carries the ChatGPT account email + plan. */
    id_token?: string;
  };

  if (!tokenJson.access_token || !tokenJson.refresh_token || typeof tokenJson.expires_in !== "number") {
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
      expires: Date.now() + tokenJson.expires_in * 1000,
      clientId: OPENAI_CLIENT_ID,
    },
    ...(tokenJson.id_token ? { idToken: tokenJson.id_token } : {}), // secret-scan-ok: runtime variable, no literal
    replaceAccountMetadata: false,
    cliProjection: {
      harness: "codex",
      order: "beforeFlush",
      onlyIfConnectedProfile: true,
    },
  };
}

export const openAICodexWebOAuth: ProviderWebOAuth = {
  start: startOpenAICodexWebOAuth,
  callback: callbackOpenAICodexWebOAuth,
};
