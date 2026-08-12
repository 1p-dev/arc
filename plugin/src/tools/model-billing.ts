// Subscription billing detection for the models/routing tools.
//
// Whether a model is served under a SUBSCRIPTION plan (flat-rate: using it
// costs plan quota, not per-token dollars) is a property of the provider AND
// the connected credential, not of the model row:
//   - openai-codex only works against a ChatGPT subscription;
//   - cloud-ollama is Ollama's flat monthly plan (catalogue cost is zero);
//   - kimi is the Kimi Code coding subscription (plan quota, catalogue cost zero);
//   - anthropic / xai are subscriptions when connected via OAuth (Claude
//     Pro/Max, X Premium/SuperGrok) but per-token when via API key;
//   - everything else (openai, google, openrouter, moonshot, ...) is per-token.
// Mirrors ui/src/components/modelProviders.ts isSubscriptionServed -- keep the
// two tables in step.

import * as fs from "node:fs";
import { resolveAuthStorePathForDisplay } from "openclaw/plugin-sdk/agent-runtime";

const ALWAYS_SUBSCRIPTION = new Set([
  "openai-codex",
  "cloud-ollama",
  "kimi",
  "kimi-code",
  "kimi-coding",
]);
const OAUTH_SUBSCRIPTION = new Set(["anthropic", "xai"]);

function readProfileType(provider: string): string | undefined {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(resolveAuthStorePathForDisplay(), "utf-8"),
    ) as {
      profiles?: Record<string, { type?: string }>;
    };
    const prof = parsed.profiles?.[`${provider}:default`];
    if (prof?.type) return String(prof.type);
  } catch {
    // Missing or unreadable auth state leaves the provider unclassified.
  }
  return undefined;
}

/** True when models of this provider are plan-billed on this instance. */
export function isSubscriptionServed(provider: string): boolean {
  if (ALWAYS_SUBSCRIPTION.has(provider)) return true;
  if (!OAUTH_SUBSCRIPTION.has(provider)) return false;
  return readProfileType(provider) === "oauth";
}
