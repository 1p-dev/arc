import type {
  AdapterAccountListing,
  VirtualAccountDisplay,
  VirtualAccountDisplayStatus,
  VirtualAccountModelEffort,
  VirtualAccountSnapshot,
} from "player-one/plugin-sdk/virtual-account-adapter";
import {
  parseVendorSuspension,
  redactVirtualAccountDisplay,
  safeVendorAppealUrl,
} from "player-one/plugin-sdk/virtual-account-adapter";
import type { CliProxyVendorUsageAccountType } from "./vendor-usage.js";

type AccountKind = VirtualAccountSnapshot["accountKind"];
type RoutableKind = VirtualAccountSnapshot["servedKinds"][number];
type EffortLevel = VirtualAccountModelEffort["levels"][number];

const MAX_ACCOUNTS = 64;
const MAX_MODELS_PER_ACCOUNT = 512;
const SHORT_TEXT_MAX = 80;
const REF_RE = /^[A-Za-z0-9._:-]{1,23}$/u;
const TYPE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/()+-]{0,127}$/u;
const PREFIX_RE = /^[a-z][a-z0-9]{0,7}$/u;
const PLAN_RE = /^[a-z][a-z0-9_-]{0,23}$/u;
const RESERVED_PREFIXES = new Set(["default"]);
const SECRET_PREFIX_RE = /^(?:sk-|sk_|pk_|rk_|ghp_|gho_|github_pat_|AIza|eyJ[A-Za-z0-9_-]*\.)/u;
const LONG_OPAQUE_TOKEN_RE = /^[A-Za-z0-9+/=_-]{36,}$/u;
const ANTIGRAVITY_CEILING_RE = /^(?<base>.+?)-(?<suffix>high|xhigh)$/iu;
const DEFINITION_LEVELS: ReadonlySet<string> = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

const SIGN_IN_BASE_KINDS: readonly RoutableKind[] = ["chat", "image-description", "pdf-reading"];
const CODEX_SIGN_IN_KINDS: readonly RoutableKind[] = ["chat", "image-description", "pdf-reading", "image-generation"];
const API_BASE_KINDS: readonly RoutableKind[] = ["chat", "judgement", "image-description", "pdf-reading"];
const OPENAI_API_KINDS: readonly RoutableKind[] = [
  "chat",
  "judgement",
  "image-description",
  "pdf-reading",
  "image-generation",
  "embedding",
];
const GOOGLE_API_KINDS: readonly RoutableKind[] = [
  "chat",
  "judgement",
  "image-description",
  "video-description",
  "pdf-reading",
  "embedding",
];

export type MappedCliProxyUpstream = {
  provider: string;
  accountKind: AccountKind;
  vendorUsageType?: CliProxyVendorUsageAccountType;
};

const API_KEY_PROVIDER_MAP: Readonly<Record<string, string>> = {
  claude: "anthropic",
  anthropic: "anthropic",
  codex: "openai",
  openai: "openai",
  gemini: "google",
  "gemini-cli": "google",
  google: "google",
  aistudio: "google",
  vertex: "google",
  xai: "xai",
  "x-ai": "xai",
  grok: "xai",
  groq: "groq",
  kimi: "moonshot",
  moonshot: "moonshot",
  mistral: "mistral",
  deepseek: "deepseek",
  openrouter: "openrouter",
  zai: "zai",
  minimax: "minimax",
  together: "together",
  fireworks: "fireworks",
  perplexity: "perplexity",
  cerebras: "cerebras",
};

/**
 * Strict upstream provider mapping matching D-1203 / Section 01 table.
 * Antigravity ALWAYS maps to `"google-antigravity"` (NEVER `"anthropic"` or `"google"`).
 * Unknown/unmapped backends fail closed to `provider: "cliproxy"`, `accountKind: "api"`.
 */
export function mapCliProxyUpstreamAccount(rawType: string, isSignIn: boolean): MappedCliProxyUpstream {
  const type = rawType.trim().toLowerCase();
  if (type === "antigravity") {
    return { provider: "google-antigravity", accountKind: "subscription", vendorUsageType: "antigravity" };
  }
  if (isSignIn) {
    if (type === "claude") {
      return { provider: "anthropic", accountKind: "subscription", vendorUsageType: "claude" };
    }
    if (type === "codex") {
      return { provider: "openai-codex", accountKind: "subscription", vendorUsageType: "codex" };
    }
    if (type === "gemini" || type === "gemini-cli") {
      return { provider: "google-gemini-cli", accountKind: "subscription" };
    }
    if (type === "kimi") {
      return { provider: "kimi", accountKind: "subscription", vendorUsageType: "kimi" };
    }
    if (type === "xai" || type === "grok") {
      return { provider: "xai", accountKind: "subscription", vendorUsageType: "xai" };
    }
  }
  const apiProvider = Object.hasOwn(API_KEY_PROVIDER_MAP, type) ? API_KEY_PROVIDER_MAP[type] : undefined;
  if (apiProvider) {
    return { provider: apiProvider, accountKind: "api" };
  }
  return { provider: "cliproxy", accountKind: "api" };
}

/** Routing kinds this virtual account can safely serve over CLIProxyAPI wires. */
export function servedKindsForCliProxyAccount(provider: string, accountKind: AccountKind): RoutableKind[] {
  if (accountKind === "subscription") {
    return provider === "openai-codex" ? [...CODEX_SIGN_IN_KINDS] : [...SIGN_IN_BASE_KINDS];
  }
  if (provider === "openai") {
    return [...OPENAI_API_KINDS];
  }
  if (provider === "google") {
    return [...GOOGLE_API_KINDS];
  }
  return [...API_BASE_KINDS];
}

/** Map an upstream provider id or credential type hint to CLIProxyAPI's vendor usage type, if supported. */
export function resolveCliProxyVendorUsageType(
  hint?: string,
  upstreamProvider?: string,
): CliProxyVendorUsageAccountType | undefined {
  const candidates = [hint, upstreamProvider]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim().toLowerCase());
  for (const value of candidates) {
    if (value === "claude" || value === "anthropic") {
      return "claude";
    }
    if (value === "codex" || value === "openai-codex") {
      return "codex";
    }
    if (value === "antigravity" || value === "google-antigravity") {
      return "antigravity";
    }
    if (value === "kimi" || value === "kimi-coding") {
      return "kimi";
    }
    if (value === "xai" || value === "grok") {
      return "xai";
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** True when a string resembles an API key, JWT, or bearer token and must be stripped. */
export function looksLikeCliProxySecret(value: string): boolean {
  const trimmed = value.trim();
  return SECRET_PREFIX_RE.test(trimmed) || LONG_OPAQUE_TOKEN_RE.test(trimmed);
}

function safeShortText(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw || raw.length > SHORT_TEXT_MAX || /[\p{Cc}\p{Cf}]/u.test(raw) || looksLikeCliProxySecret(raw)) {
    return undefined;
  }
  return raw;
}

function parseIsoMs(value: unknown): number | undefined {
  const raw = text(value);
  if (!raw) {
    return undefined;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function isOpaquePrefix(value: string | undefined): value is string {
  return Boolean(value && PREFIX_RE.test(value) && !RESERVED_PREFIXES.has(value) && !looksLikeCliProxySecret(value));
}

function stripRawModelIds(raw: unknown): string[] {
  const list = isRecord(raw) && Array.isArray(raw.models) ? raw.models : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of list.slice(0, MAX_MODELS_PER_ACCOUNT)) {
    if (!isRecord(entry)) {
      continue;
    }
    const id = text(entry.id);
    if (!id || !MODEL_ID_RE.test(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

function inferPrefixFromModelIds(ids: readonly string[]): string | undefined {
  if (ids.length === 0 || ids.length >= MAX_MODELS_PER_ACCOUNT) {
    return undefined;
  }
  const set = new Set(ids);
  let found: string | undefined;
  let prefixedCount = 0;
  for (const id of set) {
    const slash = id.indexOf("/");
    if (slash <= 0) {
      continue;
    }
    const prefix = id.slice(0, slash);
    if (!isOpaquePrefix(prefix) || !set.has(id.slice(slash + 1))) {
      return undefined;
    }
    if (found !== undefined && found !== prefix) {
      return undefined;
    }
    found = prefix;
    prefixedCount += 1;
  }
  if (!found || prefixedCount === 0) {
    return undefined;
  }
  for (const id of set) {
    if (!id.includes("/") && !set.has(`${found}/${id}`)) {
      return undefined;
    }
  }
  return found;
}

/** Parse `/v8/management/routing/model-definitions/antigravity` into `Record<modelId, VirtualAccountModelEffort>`. */
export function parseAntigravityModelEfforts(raw: unknown): Record<string, VirtualAccountModelEffort> | undefined {
  const list = isRecord(raw) && Array.isArray(raw.models) ? raw.models : [];
  const out: Record<string, VirtualAccountModelEffort> = {};
  for (const entry of list.slice(0, MAX_MODELS_PER_ACCOUNT)) {
    if (!isRecord(entry)) {
      continue;
    }
    const id = text(entry.id);
    if (!id || !MODEL_ID_RE.test(id)) {
      continue;
    }
    const thinking = isRecord(entry.thinking) ? entry.thinking : undefined;
    const levels = (Array.isArray(thinking?.levels) ? thinking.levels : [])
      .map((level) => (typeof level === "string" ? level.trim().toLowerCase() : ""))
      .filter((level): level is EffortLevel => DEFINITION_LEVELS.has(level));
    out[id] = { levels: [...new Set(levels)], zeroAllowed: thinking?.zero_allowed === true };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeServedModelsAndWires(params: {
  provider: string;
  plainModelIds: readonly string[];
  antigravityEfforts?: Readonly<Record<string, VirtualAccountModelEffort>>;
}): {
  servedModels: string[];
  wireModelIds?: Record<string, string>;
  modelEfforts?: Record<string, VirtualAccountModelEffort>;
} {
  if (params.provider !== "google-antigravity") {
    return { servedModels: [...params.plainModelIds] };
  }
  const plainSet = new Set(params.plainModelIds.map((id) => id.toLowerCase()));
  const ceilingCountsByBase = new Map<string, number>();
  for (const id of params.plainModelIds) {
    const match = ANTIGRAVITY_CEILING_RE.exec(id);
    const base = match?.groups?.base?.toLowerCase();
    if (base) {
      ceilingCountsByBase.set(base, (ceilingCountsByBase.get(base) ?? 0) + 1);
    }
  }
  const servedModels: string[] = [];
  const wireModelIds: Record<string, string> = {};
  const modelEfforts: Record<string, VirtualAccountModelEffort> = {};
  for (const wireId of params.plainModelIds) {
    const match = ANTIGRAVITY_CEILING_RE.exec(wireId);
    const base = match?.groups?.base;
    const canCanonicalize =
      Boolean(base) && !plainSet.has(base!.toLowerCase()) && ceilingCountsByBase.get(base!.toLowerCase()) === 1;
    const canonicalId = canCanonicalize ? base! : wireId;
    servedModels.push(canonicalId);
    if (canonicalId !== wireId) {
      wireModelIds[canonicalId] = wireId;
    }
    const effort = params.antigravityEfforts?.[wireId] ?? params.antigravityEfforts?.[canonicalId];
    if (effort) {
      modelEfforts[canonicalId] = effort;
    }
  }
  return {
    servedModels,
    ...(Object.keys(wireModelIds).length > 0 ? { wireModelIds } : {}),
    ...(Object.keys(modelEfforts).length > 0 ? { modelEfforts } : {}),
  };
}

function parsePlan(rawIdToken: unknown): string | undefined {
  const plan = isRecord(rawIdToken) ? text(rawIdToken.plan_type)?.toLowerCase() : undefined;
  return plan && PLAN_RE.test(plan) ? plan : undefined;
}

function parseCodexAccountId(rawIdToken: unknown): string | undefined {
  return isRecord(rawIdToken) ? safeShortText(rawIdToken.chatgpt_account_id) : undefined;
}

function parseModelCooldowns(
  rawCooldowns: unknown,
  now: number,
): Record<string, { until: number; reason: string }> | undefined {
  if (!Array.isArray(rawCooldowns)) {
    return undefined;
  }
  const out: Record<string, { until: number; reason: string }> = {};
  for (const entry of rawCooldowns.slice(0, 64)) {
    if (!isRecord(entry)) {
      continue;
    }
    const scope = safeShortText(entry.scope)?.toLowerCase();
    const model = text(entry.model);
    const retryAt = parseIsoMs(entry.retry_at);
    if (scope === "model" && model && MODEL_ID_RE.test(model) && retryAt !== undefined && retryAt > now) {
      out[model] = { until: retryAt, reason: safeShortText(entry.reason) ?? "model_cooldown" };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Every account the router listed, before the cap and the checks that decide which of them Arc can use. */
export function cliProxyAccountListing(credentials: unknown): AdapterAccountListing {
  const files = isRecord(credentials) && Array.isArray(credentials.files) ? credentials.files : undefined;
  if (!files) {
    return { refs: [], complete: false };
  }
  const refs = files.flatMap((entry) => (isRecord(entry) ? (text(entry.auth_index) ?? []) : []));
  return { refs, complete: files.length <= MAX_ACCOUNTS && refs.length === files.length };
}

/**
 * Normalize raw CLIProxyAPI management responses into stripped `VirtualAccountSnapshot` records.
 * Strips raw API keys, tokens, and file paths; enforces `operatorScoped` PII redaction.
 */
export function normalizeCliProxyCredentialsToSnapshots(params: {
  credentials: unknown;
  modelsByRef: Record<string, unknown>;
  modelDefinitions?: Record<string, unknown>;
  unreadableModelRefs?: readonly string[];
  observedAt: number;
  label: string;
  operatorScoped: boolean;
  knownPrefixesByRef?: Readonly<Record<string, string>>;
}): VirtualAccountSnapshot[] {
  if (!isRecord(params.credentials) || !Array.isArray(params.credentials.files)) {
    return [];
  }
  const antigravityEfforts = parseAntigravityModelEfforts(params.modelDefinitions?.antigravity);
  const unreadableModelRefSet = params.unreadableModelRefs ? new Set(params.unreadableModelRefs) : undefined;
  const files = params.credentials.files.filter(isRecord).slice(0, MAX_ACCOUNTS);

  const rawPrefixByIndex = new Map<number, string | undefined>();
  const prefixCounts = new Map<string, number>();
  for (let i = 0; i < files.length; i += 1) {
    const entry = files[i];
    const ref = text(entry.auth_index);
    const listedPrefix = text(entry.prefix);
    const rawModels = ref && Object.hasOwn(params.modelsByRef, ref) ? stripRawModelIds(params.modelsByRef[ref]) : [];
    const inferred = listedPrefix ?? inferPrefixFromModelIds(rawModels);
    const resolved = inferred ?? (rawModels.length === 0 && ref ? params.knownPrefixesByRef?.[ref] : undefined);
    rawPrefixByIndex.set(i, resolved);
    if (resolved) {
      prefixCounts.set(resolved, (prefixCounts.get(resolved) ?? 0) + 1);
    }
  }

  const seenRefs = new Set<string>();
  const snapshots: VirtualAccountSnapshot[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const entry = files[i];
    const ref = text(entry.auth_index);
    const rawType = (text(entry.provider) ?? text(entry.type))?.toLowerCase();
    if (!ref || !REF_RE.test(ref) || looksLikeCliProxySecret(ref) || seenRefs.has(ref)) {
      continue;
    }
    if (!rawType || !TYPE_RE.test(rawType) || looksLikeCliProxySecret(rawType)) {
      continue;
    }
    seenRefs.add(ref);

    const isSignIn = text(entry.account_type) === "oauth";
    const mapped = mapCliProxyUpstreamAccount(rawType, isSignIn);
    const candidatePrefix = rawPrefixByIndex.get(i);
    const prefix =
      isOpaquePrefix(candidatePrefix) && prefixCounts.get(candidatePrefix) === 1 ? candidatePrefix : undefined;

    const rawModels = Object.hasOwn(params.modelsByRef, ref) ? stripRawModelIds(params.modelsByRef[ref]) : [];
    // path-comparison-allow: a model id's router prefix (`a1/claude-…`), not a filesystem path; nothing is resolved
    const plainModels = prefix ? rawModels.filter((id) => !id.startsWith(`${prefix}/`)) : rawModels;
    const { servedModels, wireModelIds, modelEfforts } = normalizeServedModelsAndWires({
      provider: mapped.provider,
      plainModelIds: plainModels,
      antigravityEfforts,
    });

    const status: VirtualAccountDisplayStatus =
      entry.disabled === true
        ? "disabled_upstream"
        : entry.requires_sign_in === true
          ? "sign_in_failed"
          : servedModels.length === 0
            ? "not_serving"
            : "active";

    // CLIProxyAPI v8.1.14 switches a suspended account off itself and says why: `status_message: "tos_violation"`
    // and, on v8 reads, `tos_appeal_url`. Carried only while the router has it off, so the day the router reports
    // it active again (an appeal won, the operator's re-enable) the suspension is gone from the next sync.
    const appealUrl = safeVendorAppealUrl(entry.tos_appeal_url);
    const suspension =
      status === "disabled_upstream" && parseVendorSuspension(safeShortText(entry.status_message))
        ? { ...(appealUrl ? { appealUrl } : {}) }
        : undefined;

    // Only sign-in accounts carry emails/plans/accountIds; API-key accounts can place the raw key in `account` or `label`.
    const codexAccountId =
      isSignIn && mapped.provider === "openai-codex" ? parseCodexAccountId(entry.id_token) : undefined;
    const rawDisplay: VirtualAccountDisplay = {
      ...(isSignIn && safeShortText(entry.email) ? { email: safeShortText(entry.email) } : {}),
      ...(codexAccountId ? { accountId: codexAccountId } : {}),
      ...(isSignIn && parsePlan(entry.id_token) ? { plan: parsePlan(entry.id_token) } : {}),
      status,
      ...(suspension ? { suspension } : {}),
    };
    const display = redactVirtualAccountDisplay(rawDisplay, { operatorScoped: params.operatorScoped });
    const nextRetryAt = parseIsoMs(entry.next_retry_after);
    const modelCooldowns = parseModelCooldowns(entry.cooldowns, params.observedAt);

    const modelListUnreadable =
      Boolean(unreadableModelRefSet?.has(ref)) && status !== "disabled_upstream" && status !== "sign_in_failed";

    snapshots.push({
      provider: mapped.provider,
      accountKind: mapped.accountKind,
      ref,
      ...(prefix ? { prefix } : {}),
      servedModels,
      servedKinds: servedKindsForCliProxyAccount(mapped.provider, mapped.accountKind),
      ...(wireModelIds ? { wireModelIds } : {}),
      ...(modelEfforts ? { modelEfforts } : {}),
      ...(display ? { display } : {}),
      label: params.label,
      observedAt: params.observedAt,
      ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
      ...(modelCooldowns ? { modelCooldowns } : {}),
      ...(modelListUnreadable ? { modelListUnreadable: true } : {}),
    });
  }
  return snapshots;
}

/** Allocate stable opaque prefixes (`a1`, `a2`, ...) for unnamed account refs without colliding with existing ones. */
export function allocateCliProxyOpaquePrefixes(
  refs: readonly string[],
  options?: {
    existingPrefixes?: ReadonlySet<string>;
    preferredPrefixes?: Readonly<Record<string, string>>;
  },
): Array<{ ref: string; prefix: string }> {
  const used = new Set<string>(RESERVED_PREFIXES);
  for (const existing of options?.existingPrefixes ?? []) {
    used.add(existing.trim().toLowerCase());
  }
  let counter = 1;
  const nextPrefix = (): string => {
    while (used.has(`a${counter}`)) {
      counter += 1;
    }
    const candidate = `a${counter}`;
    used.add(candidate);
    counter += 1;
    return candidate;
  };
  const seenRefs = new Set<string>();
  const out: Array<{ ref: string; prefix: string }> = [];
  for (const rawRef of refs.slice(0, MAX_ACCOUNTS)) {
    const ref = rawRef.trim();
    if (!ref || seenRefs.has(ref)) {
      continue;
    }
    seenRefs.add(ref);
    const preferred = options?.preferredPrefixes?.[ref]?.trim().toLowerCase();
    const prefix = isOpaquePrefix(preferred) && !used.has(preferred) ? preferred : nextPrefix();
    used.add(prefix);
    out.push({ ref, prefix });
  }
  return out;
}
