/**
 * Canon fact: what an operator notice CALLS one provider account.
 *
 * Every "this account can no longer sign in" surface names the same thing --
 * the dashboard's dead-provider alert, the terminal-credential card on the main
 * session, the refused-discovery-key card -- and each of them used to derive
 * the name itself. They disagreed, and the cheapest of them won the incident:
 * on 2026-09-15 the operator's dashboard announced that "default" could not log
 * in. "default" is the tail of the profile id `xai:default`. Nothing on the row
 * said xAI, and nothing said which account.
 *
 * So the fact is one fact, in two halves, and this module owns both:
 *
 * - The PROVIDER's consumer label. `openai-codex` is "ChatGPT subscription",
 *   never "Codex" (operator ruling 2026-09-14, #732), and `xai` is "xAI". The
 *   usage panels' `PROVIDER_LABELS` (infra/provider-usage.shared.ts) is now a
 *   derived view of this table, so the Usage page, the Accounts page and a
 *   notice cannot drift.
 * - The ACCOUNT's own label, in precedence order: the operator's account name
 *   (canon/account-name.ts), then the sign-in email, then the profile id's own
 *   tail. The last one is a fallback, never the whole subject: an operator
 *   reads "xAI (default)" and knows what died; they read "default" and do not.
 *
 * NOT this fact: `providerDisplayName` (agents/providers/provider-issue.ts)
 * names a provider inside failure and fallback PROSE, where the fallback cards
 * own their own wording ("Reconnect ChatGPT"). It stays separate on purpose;
 * this table is the one an account notice reads.
 */

import { normalizeProviderId } from "../agents/provider-id.js";

/**
 * What each provider is CALLED to the person who pays for it. Keyed by
 * normalised provider id (`normalizeProviderId` already folds `kimi-code`,
 * `kimi-coding` and `z.ai` into their canonical ids, so no alias rows here).
 */
export const PROVIDER_CONSUMER_LABELS: Record<string, string> = {
  anthropic: "Claude",
  "cloud-ollama": "Ollama Cloud",
  cliproxy: "CLIProxyAPI",
  cohere: "Cohere",
  deepseek: "DeepSeek",
  fal: "fal",
  gemini: "Google Gemini",
  "github-copilot": "Copilot",
  google: "Google",
  "google-gemini-cli": "Gemini",
  "google-vertex": "Google Vertex AI",
  groq: "Groq",
  kimi: "Kimi Code",
  minimax: "MiniMax",
  "minimax-portal": "MiniMax Token Plan",
  modelstudio: "Model Studio Coding Plan",
  "modelstudio-api": "Model Studio API",
  mistral: "Mistral",
  moonshot: "Kimi API",
  ollama: "Ollama",
  openai: "OpenAI",
  "openai-codex": "ChatGPT subscription",
  openrouter: "OpenRouter",
  "player-one-provider": "Player One",
  "qianfan-token-plan": "Qianfan Token Plan",
  together: "Together",
  typesafe: "TypeSafe",
  xai: "xAI",
  "volcengine-plan": "Volcengine Coding Plan",
  xiaomi: "Xiaomi",
  "xiaomi-token-plan": "Xiaomi MiMo Token Plan",
  zai: "z.ai",
};

/** The last thing a notice can honestly say when it has no provider at all. */
export const UNKNOWN_PROVIDER_LABEL = "Provider";

/**
 * The provider's consumer label. An id this table does not know is returned as
 * the caller spelled it rather than title-cased: the id may be a providers-store
 * ROW id the operator chose (`moonshot-kimi-api`), and mangling their own
 * spelling reads as a different thing failing.
 */
export function providerConsumerLabel(provider: string | undefined): string {
  const raw = provider?.trim();
  if (!raw) {
    return UNKNOWN_PROVIDER_LABEL;
  }
  return PROVIDER_CONSUMER_LABELS[normalizeProviderId(raw)] ?? raw;
}

/** The operator-facing half of a profile id: `xai:default` -> `default`. */
export function accountLabelFromProfileId(profileId: string | undefined): string | undefined {
  const raw = profileId?.trim();
  if (!raw) {
    return undefined;
  }
  const separator = raw.indexOf(":");
  const tail = separator >= 0 ? raw.slice(separator + 1).trim() : raw;
  return tail || undefined;
}

/** The provider id a profile id carries: `xai:default` -> `xai`. */
export function providerFromProfileId(profileId: string | undefined): string | undefined {
  const raw = profileId?.trim();
  if (!raw) {
    return undefined;
  }
  const separator = raw.indexOf(":");
  const head = separator >= 0 ? raw.slice(0, separator).trim() : raw;
  return head || undefined;
}

export type ProviderAccountSubjectInput = {
  /** Provider id as stored on the credential or the providers-store row. */
  provider?: string;
  /** Auth profile id, e.g. `xai:default`. */
  profileId?: string;
  /** Operator-authored account name (canon/account-name.ts). */
  accountName?: string;
  /** Sign-in email captured for the account. */
  email?: string;
};

export type DescribedProviderAccount = {
  /** "xAI" -- always present, never the bare profile id. */
  provider: string;
  /** "d4@example.com", "FRANK", or the profile id's tail. Absent when unknown. */
  account?: string;
  /** "xAI (FRANK)", or "xAI" when the account cannot be named. */
  subject: string;
};

/**
 * Name one provider account the way every operator notice must name it.
 *
 * Total on junk: an absent provider falls back to the profile id's head and
 * then to "Provider", and an account label that merely repeats the provider is
 * dropped rather than stuttered ("xAI (xai)").
 */
export function describeProviderAccount(input: ProviderAccountSubjectInput): DescribedProviderAccount {
  const providerId = input.provider?.trim() || providerFromProfileId(input.profileId);
  const provider = providerConsumerLabel(providerId);
  const account = input.accountName?.trim() || input.email?.trim() || accountLabelFromProfileId(input.profileId);
  if (
    !account ||
    account.toLowerCase() === provider.toLowerCase() ||
    (providerId && account.toLowerCase() === providerId.toLowerCase())
  ) {
    return { provider, subject: provider };
  }
  return { provider, account, subject: `${provider} (${account})` };
}

/** The subject alone, for the many callers that only interpolate it. */
export function providerAccountSubject(input: ProviderAccountSubjectInput): string {
  return describeProviderAccount(input).subject;
}
