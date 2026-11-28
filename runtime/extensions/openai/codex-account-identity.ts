import {
  cleanupPlanLabel,
  type ProviderAccountIdentityResult,
  type ProviderFetchAccountIdentityContext,
  type StoredProviderAccount,
} from "player-one/plugin-sdk/provider-sign-in";

/** ChatGPT (openai-codex) plan labels keyed by the token's plan_type. */
export const CODEX_PLAN_LABELS: Record<string, string> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};

/** Branded ChatGPT plan name as marketed on the web, e.g. "ChatGPT Pro". */
export function brandedCodexPlan(planType: string | undefined): string | undefined {
  if (!planType) {
    return undefined;
  }
  const known = CODEX_PLAN_LABELS[planType];
  if (known) {
    return `ChatGPT ${known}`;
  }
  // Unknown/new plan code: present a cleaned-up version rather than nothing.
  const cleaned = cleanupPlanLabel(planType);
  return cleaned ? `ChatGPT ${cleaned}` : undefined;
}

/**
 * Decode a JWT payload (middle segment) without verifying the signature.
 * Used only to read public identity claims from provider-issued tokens the
 * runtime already holds -- never for a trust/authorisation decision.
 */
function decodeJwtPayload(jwt: string): Record<string, unknown> | undefined {
  try {
    const seg = jwt.split(".")[1];
    if (!seg) {
      return undefined;
    }
    const json = Buffer.from(seg, "base64url").toString("utf-8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build the ChatGPT account from the OAuth id_token (or, for backfill where no
 * id_token was stored, the access token). Both are JWTs carrying the
 * `https://api.openai.com/auth` claim with plan + account id, and usually the
 * email -- so there is no network call: the identity is already in the token.
 */
export function buildOpenAICodexAccount(params: {
  idToken?: string;
  access?: string;
}): StoredProviderAccount | undefined {
  const payload =
    (params.idToken ? decodeJwtPayload(params.idToken) : undefined) ??
    (params.access ? decodeJwtPayload(params.access) : undefined);
  if (!payload) {
    return undefined;
  }

  const auth = (payload["https://api.openai.com/auth"] as Record<string, unknown> | undefined) ?? {};
  const profile = (payload["https://api.openai.com/profile"] as Record<string, unknown> | undefined) ?? {};
  const planType = typeof auth.chatgpt_plan_type === "string" ? auth.chatgpt_plan_type.toLowerCase() : undefined;
  // The OIDC id_token carries `email` at the top level; the API access token
  // (used by the backfill path) instead nests it under the profile claim.
  const email =
    typeof payload.email === "string" ? payload.email : typeof profile.email === "string" ? profile.email : undefined;
  const accountId = typeof auth.chatgpt_account_id === "string" ? auth.chatgpt_account_id : undefined;
  const userId = typeof auth.chatgpt_user_id === "string" ? auth.chatgpt_user_id : undefined;
  const accountUserId = typeof auth.chatgpt_account_user_id === "string" ? auth.chatgpt_account_user_id : undefined;
  // Nothing useful resolved -- don't store an empty shell.
  if (!email && !planType && !accountId && !userId && !accountUserId) {
    return undefined;
  }

  // Org name, present when the id_token was requested with organizations.
  let orgName: string | undefined;
  const orgs = auth.organizations;
  if (Array.isArray(orgs)) {
    const def = orgs.find((o) => o && typeof o === "object" && (o as Record<string, unknown>).is_default) ?? orgs[0];
    const title =
      def && typeof def === "object"
        ? ((def as Record<string, unknown>).title ?? (def as Record<string, unknown>).name)
        : undefined;
    if (typeof title === "string") {
      orgName = title;
    }
  }

  return {
    provider: "openai-codex",
    profileSource: "oauth",
    email,
    name: typeof payload.name === "string" ? payload.name : typeof profile.name === "string" ? profile.name : undefined,
    plan: planType,
    planLabel: brandedCodexPlan(planType),
    orgName,
    accountId,
    userId,
    accountUserId,
    fetchedAt: Date.now(),
    // Raw ChatGPT account claims (no token material) -- UI untangles.
    details: {
      planType,
      accountId,
      userId,
      accountUserId,
      computeResidency: typeof auth.chatgpt_compute_residency === "string" ? auth.chatgpt_compute_residency : undefined,
      emailVerified: typeof profile.email_verified === "boolean" ? profile.email_verified : undefined,
    },
  };
}

export function fetchOpenAICodexAccountIdentity(
  ctx: ProviderFetchAccountIdentityContext,
): ProviderAccountIdentityResult | undefined {
  const account = buildOpenAICodexAccount({ idToken: ctx.idToken, access: ctx.access }); // secret-scan-ok: runtime variable, no literal
  return account ? { account, mergeExisting: true } : undefined;
}
