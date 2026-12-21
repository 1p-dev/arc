import { ACCOUNT_KINDS, type AccountKind } from "../../canon/account-kind.js";
import type { RoutableKind } from "../../canon/account-routability.js";
import { isRoutingKind } from "../../canon/routing-kinds.js";
import {
  VIRTUAL_ACCOUNT_DISPLAY_STATUSES,
  type VirtualAccountDisplay,
  type VirtualAccountDisplayStatus,
  type VirtualAccountFields,
  type VirtualAccountVia,
} from "../providers/virtual-account-adapter.js";
import type { AuthProfileCredential, VirtualAccountCredential } from "./types.js";

const MAX_SERVED_MODELS = 512;
const MAX_WIRE_MODEL_IDS = 512;
const MAX_DISPLAY_TEXT_LEN = 128;
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_ACCOUNT_KINDS: ReadonlySet<string> = new Set(ACCOUNT_KINDS);
const VALID_DISPLAY_STATUSES: ReadonlySet<string> = new Set(VIRTUAL_ACCOUNT_DISPLAY_STATUSES);

const GENERIC_VIRTUAL_PLAN_NAMES = new Set([
  "claude",
  "anthropic",
  "chatgpt",
  "openai",
  "openai-codex",
  "codex",
  "antigravity",
  "google-antigravity",
]);

const CODEX_VIRTUAL_PLAN_CODES: Readonly<Record<string, string>> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};

const CLAUDE_VIRTUAL_PLAN_CODES: Readonly<Record<string, string>> = {
  free: "Claude Free",
  pro: "Claude Pro",
  max: "Claude Max",
  "max 5x": "Claude Max 5x",
  max_5x: "Claude Max 5x",
  "max 20x": "Claude Max 20x",
  max_20x: "Claude Max 20x",
  team: "Claude Team",
  enterprise: "Claude Enterprise",
};

const ANTIGRAVITY_VIRTUAL_PLAN_CODES: Readonly<Record<string, string>> = {
  free: "Free",
  pro: "Pro",
  ultra: "Ultra",
  "ultra-lite": "Ultra Lite",
};

/**
 * Format an observed virtual-account plan tier into the same human label direct accounts display
 * (e.g. `"plus"` on `openai-codex` -> `"ChatGPT Plus"`, `"Claude Max 20x"` preserved verbatim).
 * Returns `undefined` when empty or when the value is only a generic service name.
 */
export function formatVirtualAccountPlanLabel(provider: string, rawPlan: string | undefined): string | undefined {
  const trimmed = typeof rawPlan === "string" ? rawPlan.trim() : "";
  if (!trimmed || trimmed.length > MAX_DISPLAY_TEXT_LEN) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (GENERIC_VIRTUAL_PLAN_NAMES.has(lower)) {
    return undefined;
  }
  const normalizedProvider = provider.trim().toLowerCase();
  if (normalizedProvider === "openai-codex" || normalizedProvider === "codex") {
    if (lower.startsWith("chatgpt ")) {
      return trimmed;
    }
    const suffixMatch = /^([a-z][a-z0-9_-]{0,23})(\s+\(\$[0-9.,]+\))?$/iu.exec(trimmed);
    if (suffixMatch) {
      const code = suffixMatch[1].toLowerCase();
      const suffix = suffixMatch[2] ?? "";
      const known = CODEX_VIRTUAL_PLAN_CODES[code];
      if (known) {
        return `ChatGPT ${known}${suffix}`;
      }
    }
    return trimmed;
  }
  if (normalizedProvider === "anthropic" || normalizedProvider === "claude") {
    if (lower.startsWith("claude ")) {
      return trimmed;
    }
    const known = CLAUDE_VIRTUAL_PLAN_CODES[lower];
    return known ?? trimmed;
  }
  if (normalizedProvider === "google-antigravity" || normalizedProvider === "antigravity") {
    const known = ANTIGRAVITY_VIRTUAL_PLAN_CODES[lower];
    return known ?? trimmed;
  }
  return trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown, maxLen = 256): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) {
    return undefined;
  }
  return trimmed;
}

/** Parse a `VirtualAccountVia` transport binding; returns undefined when malformed. */
export function parseVirtualAccountVia(raw: unknown): VirtualAccountVia | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const adapter = trimmedString(raw.adapter, 64);
  const connectionProfileId = trimmedString(raw.connectionProfileId, 128);
  const prefix = trimmedString(raw.prefix, 32);
  const ref = trimmedString(raw.ref, 128);
  const label = trimmedString(raw.label, 80);
  if (!adapter || !connectionProfileId || !prefix || !ref || !label) {
    return undefined;
  }
  return { adapter, connectionProfileId, prefix, ref, label };
}

/**
 * Parse a canon `AccountKind` (`"api" | "subscription" | "included"`).
 * Never accepts `"api_key"` or unknown strings.
 */
export function parseAccountKind(raw: unknown): AccountKind | undefined {
  return typeof raw === "string" && VALID_ACCOUNT_KINDS.has(raw) ? (raw as AccountKind) : undefined;
}

function parseServedModels(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const id = trimmedString(item, 160);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_SERVED_MODELS) {
      break;
    }
  }
  return out;
}

function parseServedKinds(raw: unknown): RoutableKind[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<RoutableKind>();
  const out: RoutableKind[] = [];
  for (const item of raw) {
    if (isRoutingKind(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function parseWireModelIds(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_RECORD_KEYS.has(key)) {
      continue;
    }
    const canonical = trimmedString(key, 160);
    const wire = trimmedString(value, 160);
    if (!canonical || !wire) {
      continue;
    }
    out[canonical] = wire;
    count += 1;
    if (count >= MAX_WIRE_MODEL_IDS) {
      break;
    }
  }
  return count > 0 ? out : undefined;
}

function parseVirtualAccountDisplay(raw: unknown): VirtualAccountDisplay | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const email = trimmedString(raw.email, MAX_DISPLAY_TEXT_LEN);
  const plan = trimmedString(raw.plan, MAX_DISPLAY_TEXT_LEN);
  const orgName = trimmedString(raw.orgName, MAX_DISPLAY_TEXT_LEN);
  const accountId = trimmedString(raw.accountId, MAX_DISPLAY_TEXT_LEN);
  const status =
    typeof raw.status === "string" && VALID_DISPLAY_STATUSES.has(raw.status)
      ? (raw.status as VirtualAccountDisplayStatus)
      : undefined;
  const parsed: VirtualAccountDisplay = {
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    ...(orgName ? { orgName } : {}),
    ...(accountId ? { accountId } : {}),
    ...(status ? { status } : {}),
  };
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/**
 * Validate and normalize optional virtual-account fields on a stored `ApiKeyCredential` at the store load boundary.
 *
 * Billing invariant (D-1203): a virtual account with a missing or invalid `accountKind` (including `"api_key"`)
 * fails closed to `"api"`, never open to `"subscription"`. A malformed `via` drops all virtual-account fields so a
 * corrupt entry never crashes store loading or spoofs a transport binding.
 */
export function sanitizeCredentialVirtualAccountFields(entry: Record<string, unknown>): void {
  const hasVia = "via" in entry && entry.via !== undefined;
  if (!hasVia) {
    delete entry.via;
    if ("accountKind" in entry) {
      const kind = parseAccountKind(entry.accountKind);
      if (kind) {
        entry.accountKind = kind;
      } else {
        delete entry.accountKind;
      }
    }
    return;
  }

  const via = parseVirtualAccountVia(entry.via);
  if (!via) {
    delete entry.via;
    delete entry.accountKind;
    delete entry.servedModels;
    delete entry.servedKinds;
    delete entry.wireModelIds;
    delete entry.display;
    return;
  }

  const accountKind: AccountKind = parseAccountKind(entry.accountKind) ?? "api";
  const servedModels = parseServedModels(entry.servedModels);
  const servedKinds = parseServedKinds(entry.servedKinds);
  const wireModelIds = parseWireModelIds(entry.wireModelIds);
  const display = parseVirtualAccountDisplay(entry.display);

  const validated: VirtualAccountFields = {
    accountKind,
    servedModels,
    servedKinds,
    ...(wireModelIds ? { wireModelIds } : {}),
    ...(display ? { display } : {}),
    via,
  };

  entry.accountKind = validated.accountKind;
  entry.servedModels = validated.servedModels;
  entry.servedKinds = validated.servedKinds;
  if (validated.wireModelIds) {
    entry.wireModelIds = validated.wireModelIds;
  } else {
    delete entry.wireModelIds;
  }
  if (validated.display) {
    entry.display = validated.display;
  } else {
    delete entry.display;
  }
  entry.via = validated.via;
}

/** Type guard for an `ApiKeyCredential` backed by a `VirtualAccountAdapter`. */
export function isVirtualAccountCredential(
  credential: AuthProfileCredential | undefined, // secret-scan-ok: type-only parameter
): credential is VirtualAccountCredential {
  return Boolean(
    credential &&
    "via" in credential &&
    credential.via !== undefined &&
    parseVirtualAccountVia(credential.via) !== undefined,
  );
}

/**
 * Whether a stored credential is a router copy paused/disabled in the router itself
 * (`display.status === "disabled_upstream"`). A router-paused copy is off everywhere:
 * never ordered, rotated onto, or handed out by first-key shortcuts.
 */
export function isVirtualAccountDisabledUpstream(
  credential: AuthProfileCredential | undefined, // secret-scan-ok: type-only parameter
): boolean {
  return Boolean(
    credential && isVirtualAccountCredential(credential) && credential.display?.status === "disabled_upstream",
  );
}

/** Whether `profileId` in `store` is a router copy paused/disabled in its router (`disabled_upstream`). */
export function isProfileDisabledUpstream(
  store: { profiles?: Record<string, AuthProfileCredential> } | null | undefined,
  profileId: string,
): boolean {
  return isVirtualAccountDisabledUpstream(store?.profiles?.[profileId]);
}

/**
 * Whether a stored credential can serve `modelId`. Non-virtual accounts always
 * return `true` here; virtual accounts check `display.status !== "not_serving"`
 * and match against `servedModels` / `wireModelIds`.
 */
export function virtualAccountServesModel(
  credential: AuthProfileCredential | undefined, // secret-scan-ok: type-only parameter
  modelId: string | undefined,
): boolean {
  if (!credential || !isVirtualAccountCredential(credential)) {
    return true;
  }
  if (credential.display?.status === "not_serving") {
    return false;
  }
  const target = modelId?.trim().toLowerCase();
  if (!target) {
    return true;
  }
  if (credential.servedModels.some((entry) => entry.trim().toLowerCase() === target)) {
    return true;
  }
  if (credential.wireModelIds) {
    for (const key of Object.keys(credential.wireModelIds)) {
      if (key.trim().toLowerCase() === target) {
        return true;
      }
    }
  }
  return false;
}

/** Subset of `profileIds` whose stored virtual account does not serve `modelId`. */
export function virtualProfilesNotServingModel(params: {
  profiles: Record<string, AuthProfileCredential> | undefined;
  profileIds: readonly string[];
  modelId: string | undefined;
}): string[] {
  if (!params.profiles || !params.modelId?.trim()) {
    return [];
  }
  return params.profileIds.filter(
    (profileId) => !virtualAccountServesModel(params.profiles?.[profileId], params.modelId),
  );
}
