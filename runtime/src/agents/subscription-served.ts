// Whether a provider's models are plan-billed here, answered from an auth
// profile store already in hand.
//
// `isSubscriptionServed` in tools/model-billing.ts asks the same question by
// reading the auth store file, which a tool body may do. A caller on the turn
// path may not (scripts/check-turn-path-whole-reads.mjs): the Model Router's
// need tier (agents/model-picks.ts) resolves a model for every Fold summary.
// So the classification lives here, with a form that takes the store the
// runtime already holds in memory (`ensureAuthProfileStore`), and the file
// form reads the file and asks the same rules.

/** Providers whose every account is a plan: using them costs plan quota, not per-token dollars. */
export const ALWAYS_SUBSCRIPTION = new Set([
  "openai-codex",
  "cloud-ollama",
  "kimi",
  "kimi-code",
  "kimi-coding",
  "xiaomi-token-plan",
  "modelstudio",
  "volcengine-plan",
  "minimax-portal",
  "qianfan-token-plan",
  "opencode-go",
  "github-copilot",
]);
/** Providers that are a plan when signed in with OAuth, and per token with an API key. */
export const OAUTH_SUBSCRIPTION = new Set(["anthropic", "xai"]);

export type StoredCredentialShape = { type?: unknown; provider?: unknown };

export function normalizeProviderKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * `isSubscriptionServed`, from an auth profile store already in hand. Same
 * rules, and the same reading of which provider a credential belongs to: its
 * own `provider` field, and the profile id's prefix only for a legacy row that
 * carries none. Any OAuth credential of an OAuth-plan provider proves the plan,
 * whatever its availability (#524).
 */
export function isSubscriptionServedByStore(
  provider: string,
  store: { profiles?: Readonly<Record<string, unknown>> } | undefined,
): boolean {
  const target = normalizeProviderKey(provider);
  if (ALWAYS_SUBSCRIPTION.has(target)) {
    return true;
  }
  if (!OAUTH_SUBSCRIPTION.has(target)) {
    return false;
  }
  const profiles = store?.profiles;
  if (!profiles || typeof profiles !== "object") {
    return false;
  }
  for (const [profileId, credential] of Object.entries(profiles)) {
    if (!credential || typeof credential !== "object") {
      continue;
    }
    const { type, provider: owner } = credential as StoredCredentialShape;
    if (normalizeProviderKey(type) !== "oauth") {
      continue;
    }
    const credentialProvider = normalizeProviderKey(owner);
    if (credentialProvider ? credentialProvider === target : normalizeProviderKey(profileId.split(":")[0]) === target) {
      return true;
    }
  }
  return false;
}
