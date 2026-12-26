/**
 * Canon fact: what an operator notice CALLS one provider account.
 *
 * Every "this account can no longer sign in" surface names the same thing --
 * the dashboard's dead-provider alert, the terminal-credential card on the main
 * session, the refused-discovery-key card -- and each of them used to derive
 * the name itself. They disagreed, and the cheapest of them could announce that
 * "default" could not log in. "default" is the tail of the profile id
 * `xai:default`: it says neither xAI nor which account.
 *
 * So the fact is one fact, in two halves, and this module owns both:
 *
 * - The PROVIDER's consumer label. `openai-codex` is "ChatGPT subscription",
 *   never "Codex" (operator ruling 2026-09-14, #732), and `xai` is "xAI". The
 *   usage panels' `PROVIDER_LABELS` (infra/provider-usage.shared.ts) is now a
 *   derived view of this table, so the Usage page, the Accounts page and a
 *   notice cannot drift.
 * - The ACCOUNT's own label, in precedence order: the operator's account name
 *   (canon/account-name.ts), then the account's plain kind ("sign-in", "API
 *   key", "included") when known, else the provider alone. Never a sign-in
 *   email and never a raw profile id suffix (an id can hold a UUID or email).
 *
 * NOT this fact: `providerDisplayName` (agents/providers/provider-issue.ts)
 * names a provider inside failure and fallback PROSE, where the fallback cards
 * own their own wording ("Reconnect ChatGPT"). It stays separate on purpose;
 * this table is the one an account notice reads.
 */

import { normalizeProviderId } from "../agents/provider-id.js";
import type { AccountKind } from "./account-kind.js";

/**
 * What each provider is CALLED to the person who pays for it. Keyed by
 * normalised provider id (`normalizeProviderId` already folds `kimi-code`,
 * `kimi-coding` and `z.ai` into their canonical ids, so no alias rows here).
 */
export const PROVIDER_CONSUMER_LABELS: Record<string, string> = {
  anthropic: "Claude",
  brave: "Brave Search",
  "cloud-ollama": "Ollama Cloud",
  cliproxy: "CLIProxyAPI",
  cohere: "Cohere",
  deepseek: "DeepSeek",
  elevenlabs: "ElevenLabs",
  fal: "fal",
  gemini: "Google Gemini",
  "github-copilot": "Copilot",
  google: "Google",
  "google-antigravity": "Google Antigravity",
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

export type ParsedVirtualAccountProfileId = {
  /** Upstream provider id (e.g. `"anthropic"`, `"google-antigravity"`). */
  provider: string;
  /** Virtual-account adapter id (e.g. `"cliproxy"`). */
  adapter: string;
  /** Adapter-assigned routing prefix (e.g. `"a1"`, `"a8"`). */
  prefix: string;
};

/**
 * Parses a virtual-account profile id (`<upstreamProvider>:via:<adapter>:<prefix>`),
 * returning undefined for direct and machine-held profile ids.
 */
export function parseVirtualAccountProfileId(profileId: string | undefined): ParsedVirtualAccountProfileId | undefined {
  const raw = profileId?.trim();
  if (!raw) {
    return undefined;
  }
  const parts = raw.split(":");
  if (parts.length < 4 || parts[1]?.trim().toLowerCase() !== "via") {
    return undefined;
  }
  const provider = parts[0]?.trim();
  const adapter = parts[2]?.trim();
  const prefix = parts.slice(3).join(":").trim();
  if (!provider || !adapter || !prefix) {
    return undefined;
  }
  return { provider, adapter, prefix };
}

/**
 * The operator-facing half of a profile id: `xai:default` -> `default`,
 * `anthropic:via:cliproxy:a1` -> `a1` (never raw `via:cliproxy:a1`).
 */
export function accountLabelFromProfileId(profileId: string | undefined): string | undefined {
  const raw = profileId?.trim();
  if (!raw) {
    return undefined;
  }
  const parsedVia = parseVirtualAccountProfileId(raw);
  if (parsedVia) {
    return parsedVia.prefix;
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

export type ProviderAccountKindHint = AccountKind | "oauth" | "token" | "api_key" | "machine";

/** Plain words for an account's credential kind when it has no operator-authored label. */
export function plainAccountKindLabel(
  accountKind: ProviderAccountKindHint | undefined,
): "sign-in" | "API key" | "included" | undefined {
  switch (accountKind) {
    case "subscription":
    case "oauth":
    case "token":
    case "machine":
      return "sign-in";
    case "api":
    case "api_key":
      return "API key";
    case "included":
      return "included";
    default:
      return undefined;
  }
}

/**
 * The kind an account is named by: what it is, not how it bills. A key on a plan or a flat rate has the account kind
 * "subscription" and is still a key, never a "sign-in"; a router's own accounts keep the kind the router gives them.
 */
export function accountNamingKind(
  accountKind: AccountKind | undefined,
  credential: { type?: string; via?: unknown } | undefined, // secret-scan-ok: a typed value, not a literal
): ProviderAccountKindHint | undefined {
  if (accountKind === "subscription" && credential?.type === "api_key" && !credential.via) {
    return "api_key";
  }
  return accountKind ?? (credential?.type as ProviderAccountKindHint | undefined);
}

const EMAIL_LIKE_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sanitizeAccountName(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || EMAIL_LIKE_PATTERN.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export type ProviderAccountSubjectInput = {
  /** Provider id as stored on the credential or the providers-store row. */
  provider?: string;
  /** Auth profile id, e.g. `xai:default` or `anthropic:via:cliproxy:a1`. Used to parse provider/adapter only, never rendered raw. */
  profileId?: string;
  /** Operator-authored account name (canon/account-name.ts). */
  accountName?: string;
  /**
   * @deprecated Sign-in email is intentionally never rendered in notices or refusals.
   * Kept optional for caller type compatibility.
   */
  email?: string;
  /** Plain kind fallback when the account has no operator-authored name (e.g. "subscription" -> "sign-in", "api" -> "API key"). */
  accountKind?: ProviderAccountKindHint;
  /** Human label of the virtual-account adapter (e.g. `"CLIProxyAPI"`). */
  viaLabel?: string;
};

export type DescribedProviderAccount = {
  /** "xAI" -- always present, never the bare profile id. */
  provider: string;
  /** Operator-authored account name when set (never an email, raw profile id, or kind fallback). */
  account?: string;
  /** Adapter label when routed via a virtual-account adapter (e.g. `"CLIProxyAPI"`). */
  viaLabel?: string;
  /** "xAI (FRANK)", "Claude (sign-in)", "Claude 1 · via CLIProxyAPI", or "xAI" when neither name nor kind is known. */
  subject: string;
};

function accountNameIncludesProvider(accountName: string, providerLabel: string): boolean {
  const lowerName = accountName.toLowerCase();
  const lowerProvider = providerLabel.toLowerCase();
  if (lowerName === lowerProvider) {
    return true;
  }
  if (!lowerName.startsWith(lowerProvider)) {
    return false;
  }
  const boundary = lowerName.charAt(lowerProvider.length);
  return boundary === " " || boundary === "-" || boundary === "(" || boundary === "#";
}

/**
 * Name one provider account the way every operator notice and refusal must name it.
 *
 * Total on junk: an absent provider falls back to the profile id's head and
 * then to "Provider", an account label that merely repeats the provider is
 * dropped rather than stuttered ("xAI (xai)"), raw profile id suffixes and
 * emails are never rendered (falling back to plain kind words like "sign-in" or
 * "API key" when known), and `:via:` virtual accounts format with their human
 * display name + ` · via <label>` (never raw `"via:cliproxy:a1"`).
 */
export function describeProviderAccount(input: ProviderAccountSubjectInput): DescribedProviderAccount {
  const parsedVia = parseVirtualAccountProfileId(input.profileId);
  const providerId = input.provider?.trim() || parsedVia?.provider || providerFromProfileId(input.profileId);
  const provider = providerConsumerLabel(providerId);
  const viaLabel = input.viaLabel?.trim() || (parsedVia ? providerConsumerLabel(parsedVia.adapter) : undefined);
  const accountName = sanitizeAccountName(input.accountName);
  const viaSuffix = viaLabel ? ` · via ${viaLabel}` : "";
  if (
    accountName &&
    accountName.toLowerCase() !== provider.toLowerCase() &&
    !(providerId && accountName.toLowerCase() === providerId.toLowerCase())
  ) {
    const baseSubject =
      viaLabel && accountNameIncludesProvider(accountName, provider) ? accountName : `${provider} (${accountName})`;
    return {
      provider,
      account: accountName,
      ...(viaLabel ? { viaLabel } : {}),
      subject: `${baseSubject}${viaSuffix}`,
    };
  }
  const kindLabel = plainAccountKindLabel(input.accountKind);
  if (kindLabel) {
    return {
      provider,
      ...(viaLabel ? { viaLabel } : {}),
      subject: `${provider} (${kindLabel})${viaSuffix}`,
    };
  }
  return {
    provider,
    ...(viaLabel ? { viaLabel } : {}),
    subject: `${provider}${viaSuffix}`,
  };
}

/** The subject alone, for the many callers that only interpolate it. */
export function providerAccountSubject(input: ProviderAccountSubjectInput): string {
  return describeProviderAccount(input).subject;
}

/**
 * Formats an account's display label for provider-tool approval cards (`use_for`, `set_billing`):
 * - `:via:` virtual accounts format with their human display name + ` · via <label>` (never raw `"via:cliproxy:a1"`).
 * - Direct accounts use `<providerDisplayName> (<accountName>)`, else plain kind if provided, else `<providerDisplayName>`,
 *   never a raw profile id suffix or email.
 */
export function formatToolAccountName(params: {
  profileId: string;
  provider: string;
  providerDisplayName?: string;
  accountName?: string;
  email?: string;
  accountKind?: ProviderAccountKindHint;
  viaLabel?: string;
}): string {
  const parsedVia = parseVirtualAccountProfileId(params.profileId);
  if (parsedVia || params.viaLabel?.trim()) {
    return describeProviderAccount({
      provider: params.provider,
      profileId: params.profileId,
      accountName: params.accountName,
      accountKind: params.accountKind,
      viaLabel: params.viaLabel,
    }).subject;
  }
  const name = params.providerDisplayName?.trim() || providerConsumerLabel(params.provider);
  const explicitName = sanitizeAccountName(params.accountName);
  if (explicitName) {
    return `${name} (${explicitName})`;
  }
  const kindLabel = plainAccountKindLabel(params.accountKind);
  return kindLabel ? `${name} (${kindLabel})` : name;
}
