import type {
  ProviderAccountIdentityResult,
  ProviderFetchAccountIdentityContext,
  StoredProviderAccount,
} from "player-one/plugin-sdk/provider-sign-in";
import { XAI_OAUTH_ISSUER } from "./xai-web-oauth.js";

const ACCOUNT_FETCH_TIMEOUT_MS = 8000;
export const XAI_OAUTH_USERINFO_URL = `${XAI_OAUTH_ISSUER}/oauth2/userinfo`;

/** Resolve the xAI user behind an OAuth access token through OIDC UserInfo. */
export async function fetchXaiAccount(
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<StoredProviderAccount | undefined> {
  let res: Response;
  try {
    res = await fetchFn(XAI_OAUTH_USERINFO_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(ACCOUNT_FETCH_TIMEOUT_MS),
    });
  } catch {
    return undefined;
  }
  if (!res.ok) {
    return undefined;
  }
  let data: Record<string, unknown>;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const userId = typeof data.sub === "string" ? data.sub.trim() : "";
  const email = typeof data.email === "string" ? data.email.trim() : "";
  if (!userId && !email) {
    return undefined;
  }
  return {
    provider: "xai",
    profileSource: "oauth",
    ...(email ? { email } : {}),
    ...(typeof data.name === "string" && data.name.trim() ? { name: data.name.trim() } : {}),
    ...(userId ? { userId } : {}),
    fetchedAt: Date.now(),
    details: {
      preferredUsername: typeof data.preferred_username === "string" ? data.preferred_username : undefined,
      emailVerified: typeof data.email_verified === "boolean" ? data.email_verified : undefined,
    },
  };
}

export async function fetchXaiAccountIdentity(
  ctx: ProviderFetchAccountIdentityContext,
): Promise<ProviderAccountIdentityResult | undefined> {
  if (!ctx.access) {
    return undefined;
  }
  const account = await fetchXaiAccount(ctx.access, ctx.fetchFn);
  return account ? { account } : undefined;
}
