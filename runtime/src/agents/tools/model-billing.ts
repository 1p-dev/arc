// Subscription billing detection for the models/routing tools.
//
// Whether a model is served under a SUBSCRIPTION plan (flat-rate: using it
// costs plan quota, not per-token dollars) is a property of the provider AND
// the connected credential, not of the model row:
//   - openai-codex only works against a ChatGPT subscription;
//   - cloud-ollama is Ollama's flat monthly plan (catalogue cost is zero);
//   - kimi is the Kimi Code coding subscription (plan quota, catalogue cost zero);
//   - xiaomi-token-plan is the Xiaomi MiMo Token Plan (monthly Credits,
//     catalogue cost zero);
//   - modelstudio is Alibaba's Model Studio Coding Plan (request quota,
//     catalogue cost zero; pay as you go is modelstudio-api);
//   - volcengine-plan is Volcengine's Ark Coding Plan (plan quota, catalogue
//     cost zero);
//   - minimax-portal is the MiniMax Token Plan (plan quota, catalogue cost
//     zero; usage past the quota draws purchased Credits);
//   - qianfan-token-plan is Baidu Qianfan's Token Plan Personal (plan quota,
//     catalogue cost zero);
//   - opencode-go is the OpenCode Go subscription (per-model usage limits,
//     catalogue cost zero; per token is opencode, OpenCode Zen);
//   - github-copilot is a GitHub Copilot plan (monthly AI Credits, catalogue
//     cost zero; usage past the allowance is billed per token);
//   - anthropic / xai are subscriptions when connected via OAuth (Claude
//     Pro/Max, X Premium/SuperGrok) but per-token when via API key;
//   - everything else (openai, google, openrouter, moonshot, ...) is per-token.
// Mirrors ui/src/components/modelProviders.ts isSubscriptionServed -- keep the
// two tables in step.
//
// The question is asked of the PROVIDER, so it must be answered from every
// credential the provider has, not from a representative one (#524, Zendesk
// 2381): an active Claude Max account read as non-subscription because the
// lookup only ever inspected `anthropic:default`, so a Max account connected
// as a second or named account was invisible while its own account row still
// showed the Max plan. Availability is a separate axis: a disabled or cooled
// account still proves the instance HAS the subscription.

import * as fs from "node:fs";
import { resolveAuthStorePathForDisplay } from "../auth-profiles/paths.js";

const ALWAYS_SUBSCRIPTION = new Set([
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
const OAUTH_SUBSCRIPTION = new Set(["anthropic", "xai"]);

type StoredCredentialShape = { type?: unknown; provider?: unknown };

function normalizeProviderKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * True when ANY credential stored for this provider is an OAuth one.
 *
 * The credential's own `provider` field decides which provider a row belongs
 * to; the profile-id prefix is only a fallback for legacy rows that carry no
 * provider, because ids are operator-nameable and a renamed row must still
 * resolve. Env and config credentials never appear here and so can neither
 * establish nor deny a subscription: they carry no credential type.
 */
function hasOAuthProfile(provider: string): boolean {
  const target = normalizeProviderKey(provider);
  if (!target) {
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveAuthStorePathForDisplay(), "utf-8")) as {
      profiles?: Record<string, StoredCredentialShape>;
    };
    const profiles = parsed.profiles;
    if (!profiles || typeof profiles !== "object") {
      return false;
    }
    for (const [profileId, credential] of Object.entries(profiles)) {
      if (!credential || typeof credential !== "object") {
        continue;
      }
      if (normalizeProviderKey(credential.type) !== "oauth") {
        continue;
      }
      const credentialProvider = normalizeProviderKey(credential.provider);
      if (credentialProvider) {
        if (credentialProvider === target) {
          return true;
        }
        continue;
      }
      if (normalizeProviderKey(profileId.split(":")[0]) === target) {
        return true;
      }
    }
  } catch {
    // Missing or unreadable auth state leaves the provider unclassified.
  }
  return false;
}

/** True when models of this provider are plan-billed on this instance. */
export function isSubscriptionServed(provider: string): boolean {
  const normalized = normalizeProviderKey(provider);
  if (ALWAYS_SUBSCRIPTION.has(normalized)) {
    return true;
  }
  if (!OAUTH_SUBSCRIPTION.has(normalized)) {
    return false;
  }
  return hasOAuthProfile(normalized);
}
