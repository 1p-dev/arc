/**
 * Canon fact: how the operator says a router or custom connection bills, as a
 * connection default plus optional per-model overrides (A-1129-01, D-1130;
 * Frank, 29 Nov 2026: "Yes, plan owner setting + per model", "Yes, proceed with
 * that behavior").
 *
 * - "Not set" (absent) is the default for every existing and newly connected
 *   router or custom connection, and is treated as able to bill so approval
 *   cards and billing holds continue to apply until the operator chooses.
 * - "Flat rate" behaves like a plan: resolves to the canonical phrase
 *   `in_your_plan` ("In your plan" on model rows) and `subscription` account
 *   kind, clears billing-specific holds for the affected model, allows leading
 *   chains without approval cards, and zeroes per-turn recorded cost.
 * - "Free" resolves to `free` ("Free" on model rows), clears billing-specific
 *   holds for the affected model, allows leading chains without approval cards,
 *   and zeroes per-turn recorded cost without counting as a paid plan covering
 *   other keys.
 * - "Pay per use" resolves to `pay_per_use` ("Pay per use").
 * - Billing choices NEVER turn on automatic routing or reverse an explicit
 *   disable (`D-1130-router-owner-billing-does-not-change-routing.md`).
 *
 * The UI cannot import this; its copy in `ui/src/lib/ownerBilling.ts` is pinned
 * by `owner-billing.ui-parity.test.ts`.
 */

import type { AccountKind } from "./account-kind.js";
import type { BillingPhrase } from "./billing-phrase.js";
import { isRoutingKind, type RoutingKind } from "./routing-kinds.js";

export const OWNER_BILLING_MODES = ["pay_per_use", "flat_rate", "free"] as const;
export type OwnerBillingMode = (typeof OWNER_BILLING_MODES)[number];

/** Stored value on an entry when the operator set it from Accounts. */
export const OWNER_BILLING_BY_OPERATOR = "operator" as const;
/**
 * Stored value on an entry an agent set with the `providers` tool's set_billing, after the confirm step: the entry
 * also names the confirming session and its why, so the owner sees who set it (Accounts: "by an agent, confirmed").
 */
export const OWNER_BILLING_BY_AGENT = "agent" as const;
export type OwnerBillingBy = typeof OWNER_BILLING_BY_OPERATOR | typeof OWNER_BILLING_BY_AGENT;
/** Bounds on what an agent-confirmed entry records, so a stored entry stays small. */
export const OWNER_BILLING_MAX_SESSION_LENGTH = 512;
export const OWNER_BILLING_MAX_REASON_LENGTH = 500;

/** Labels for the Accounts page selector (not_set is represented by absence in storage). */
export const OWNER_BILLING_MODE_LABELS: Readonly<Record<OwnerBillingMode | "not_set", string>> = {
  not_set: "Not set",
  pay_per_use: "Pay per use",
  flat_rate: "Flat rate",
  free: "Free",
};

/** Short descriptions shown beside the Accounts page selector. */
export const OWNER_BILLING_MODE_DESCRIPTIONS: Readonly<Record<OwnerBillingMode | "not_set", string>> = {
  not_set: "Treated as Pay per use; approval cards and billing holds still apply.",
  pay_per_use: "Billed per use; approval cards and billing holds apply.",
  flat_rate: "Behaves like a plan (shown as In your plan on model rows); no approval cards, can lead a chain.",
  free: "Costs nothing; no approval cards, can lead a chain.",
};

/** Bounds on stored per-model overrides to guard auth-profiles.json against unbounded writes. */
export const OWNER_BILLING_MAX_MODEL_ID_LENGTH = 256;
export const OWNER_BILLING_MAX_MODELS_PER_ACCOUNT = 200;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * The operator's yes to one Pay per use model being used by itself, on an account that otherwise adds nothing to a
 * bill: when, and whether on a card or on a page.
 */
export type OwnerBillingModelYes = { at: number; via: "model-allow" | "page" };

/**
 * One recorded billing choice (connection default or a single model override): the operator's from Accounts, or an
 * agent's confirmed call, which also names the confirming `session` and its `reason`. A flat shape, so the UI's copy
 * (strictNullChecks off) reads it the same way.
 */
export type OwnerBillingEntry = {
  mode: OwnerBillingMode;
  by: OwnerBillingBy;
  at: string;
  /** The confirming session's key (`by: "agent"` only). */
  session?: string;
  /** The agent's why, as it confirmed (`by: "agent"` only). */
  reason?: string;
  /**
   * The operator allowed it on a card (`by: "agent"` only). An agent's Flat rate or Free is written only with it: those
   * clear holds and read as costing nothing, which is the operator's yes to give.
   */
  allowedBy?: "operator";
  /**
   * A Pay per use model's own yes, by use. Kept on the entry it was given for, so setting the model's billing again, to
   * the same value included, asks again.
   */
  yes?: Partial<Record<RoutingKind, OwnerBillingModelYes>>;
};

/** Stored operator billing intent for one account profile in auth-profiles.json. */
export type OwnerBillingSetting = {
  /** Connection-wide default; absent means "Not set" (treated as able to bill). */
  default?: OwnerBillingEntry;
  /** Per-model overrides keyed by model id (matched exact, then case-insensitively). */
  models?: Record<string, OwnerBillingEntry>;
  /**
   * The trace an agent's Not set leaves: who cleared the connection default, when and why. Billing readers never read
   * it (Not set is the absence of `default`); Accounts says "Not set · cleared by an agent, confirmed". The operator's
   * own next choice drops it.
   */
  cleared?: OwnerBillingCleared;
};

/** An agent's clear of the connection default: the confirming session and its why. */
export type OwnerBillingCleared = { by: typeof OWNER_BILLING_BY_AGENT; at: string; session: string; reason?: string };

/** Parse a stored clear trace; anything malformed is dropped. */
export function parseOwnerBillingCleared(value: unknown): OwnerBillingCleared | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const { by, at, session, reason } = value as Record<string, unknown>;
  if (by !== OWNER_BILLING_BY_AGENT || typeof at !== "string" || !Number.isFinite(Date.parse(at))) {
    return undefined;
  }
  const confirmedIn = boundedText(session, OWNER_BILLING_MAX_SESSION_LENGTH);
  if (!confirmedIn) {
    return undefined;
  }
  const why = boundedText(reason, OWNER_BILLING_MAX_REASON_LENGTH);
  return { by: OWNER_BILLING_BY_AGENT, at, session: confirmedIn, ...(why ? { reason: why } : {}) };
}

export type OwnerBillingSource = "model" | "connection" | "not_set";

export type ResolvedOwnerBilling =
  | { mode: OwnerBillingMode; source: "model" | "connection"; entry: OwnerBillingEntry }
  | { mode: "not_set"; source: "not_set" };

/** Projection sent to Accounts UI and read-only tools for a configurable connection. */
export type OwnerBillingView = {
  configurable: true;
  default?: OwnerBillingEntry;
  models: Record<string, OwnerBillingEntry>;
  /** An agent's Not set, while the default stays unset. */
  cleared?: OwnerBillingCleared;
  /** The router connection profile this setting was inherited from (e.g. `cliproxy:default`), when inherited. */
  inheritedFrom?: string;
};

export function isOwnerBillingMode(value: unknown): value is OwnerBillingMode {
  return typeof value === "string" && (OWNER_BILLING_MODES as readonly string[]).includes(value);
}

/** Validate and normalize a model id key for per-model billing overrides. */
export function normalizeOwnerBillingModelId(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > OWNER_BILLING_MAX_MODEL_ID_LENGTH) {
    return undefined;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return undefined;
    }
  }
  if (FORBIDDEN_KEYS.has(trimmed.toLowerCase()) || FORBIDDEN_KEYS.has(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) {
    return undefined;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return undefined;
    }
  }
  return trimmed;
}

/** A Pay per use entry's stored yes, use by use; a malformed one is dropped, so that use asks again. */
function parseModelYes(mode: OwnerBillingMode, value: unknown): Pick<OwnerBillingEntry, "yes"> {
  if (mode !== "pay_per_use" || !value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const yes: Partial<Record<RoutingKind, OwnerBillingModelYes>> = {};
  for (const [kind, raw] of Object.entries(value as Record<string, unknown>)) {
    const { at, via } = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    if (
      isRoutingKind(kind) &&
      typeof at === "number" &&
      Number.isFinite(at) &&
      (via === "model-allow" || via === "page")
    ) {
      yes[kind] = { at, via };
    }
  }
  return Object.keys(yes).length > 0 ? { yes } : {};
}

/** Parse one stored entry; returns undefined for anything malformed (degrades to Not set). */
export function parseOwnerBillingEntry(value: unknown): OwnerBillingEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const { mode, by, at, session, reason, allowedBy, yes } = value as Record<string, unknown>;
  if (!isOwnerBillingMode(mode) || typeof at !== "string" || !Number.isFinite(Date.parse(at))) {
    return undefined;
  }
  if (by === OWNER_BILLING_BY_OPERATOR) {
    return { mode, by: OWNER_BILLING_BY_OPERATOR, at, ...parseModelYes(mode, yes) };
  }
  if (by !== OWNER_BILLING_BY_AGENT) {
    return undefined;
  }
  // An agent's entry is only good with the session that confirmed it: without one nobody can see who set it.
  const confirmedIn = boundedText(session, OWNER_BILLING_MAX_SESSION_LENGTH);
  if (!confirmedIn) {
    return undefined;
  }
  const why = boundedText(reason, OWNER_BILLING_MAX_REASON_LENGTH);
  return {
    mode,
    by: OWNER_BILLING_BY_AGENT,
    at,
    session: confirmedIn,
    ...(why ? { reason: why } : {}),
    ...(allowedBy === OWNER_BILLING_BY_OPERATOR ? { allowedBy: OWNER_BILLING_BY_OPERATOR } : {}),
    ...parseModelYes(mode, yes),
  };
}

/**
 * Who set an entry, as the owner reads it: "you"; "an agent, allowed by you" for an agent's change the operator
 * allowed on a card; "an agent, confirmed" for one the agent confirmed itself (Pay per use, Not set).
 */
export function ownerBillingSetByWords(entry: Pick<OwnerBillingEntry, "by" | "allowedBy">): string {
  if (entry.by !== OWNER_BILLING_BY_AGENT) {
    return "you";
  }
  return entry.allowedBy === OWNER_BILLING_BY_OPERATOR ? "an agent, allowed by you" : "an agent, confirmed";
}

/** Parse one account's stored ownerBilling block; malformed pieces degrade to Not set. */
export function parseOwnerBillingSetting(value: unknown): OwnerBillingSetting | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const defaultEntry = parseOwnerBillingEntry(record.default);
  let models: Record<string, OwnerBillingEntry> | undefined;
  if (record.models && typeof record.models === "object" && !Array.isArray(record.models)) {
    const out: Record<string, OwnerBillingEntry> = {};
    let count = 0;
    for (const [rawKey, rawEntry] of Object.entries(record.models as Record<string, unknown>)) {
      if (count >= OWNER_BILLING_MAX_MODELS_PER_ACCOUNT) {
        break;
      }
      const key = normalizeOwnerBillingModelId(rawKey);
      const entry = key ? parseOwnerBillingEntry(rawEntry) : undefined;
      if (key && entry) {
        out[key] = entry;
        count += 1;
      }
    }
    if (count > 0) {
      models = out;
    }
  }
  // A clear trace stands only beside an unset default.
  const cleared = defaultEntry ? undefined : parseOwnerBillingCleared(record.cleared);
  if (!defaultEntry && !models && !cleared) {
    return undefined;
  }
  return {
    ...(defaultEntry ? { default: defaultEntry } : {}),
    ...(models ? { models } : {}),
    ...(cleared ? { cleared } : {}),
  };
}

/** Find a per-model override by exact key, falling back to case-insensitive match. */
export function findOwnerBillingModelEntry(
  setting: OwnerBillingSetting | undefined,
  modelId: string | undefined,
): OwnerBillingEntry | undefined {
  const models = setting?.models;
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!models || !trimmed) {
    return undefined;
  }
  if (Object.hasOwn(models, trimmed)) {
    return models[trimmed];
  }
  const lower = trimmed.toLowerCase();
  for (const [key, entry] of Object.entries(models)) {
    if (key.trim().toLowerCase() === lower) {
      return entry;
    }
  }
  return undefined;
}

/** Resolve the effective owner billing mode for a connection or a specific model on it. */
export function resolveOwnerBilling(setting: OwnerBillingSetting | undefined, modelId?: string): ResolvedOwnerBilling {
  const modelEntry = findOwnerBillingModelEntry(setting, modelId);
  if (modelEntry) {
    return { mode: modelEntry.mode, source: "model", entry: modelEntry };
  }
  if (setting?.default) {
    return { mode: setting.default.mode, source: "connection", entry: setting.default };
  }
  return { mode: "not_set", source: "not_set" };
}

/** Map a resolved owner billing mode to one of the five canonical billing phrases. */
export function ownerBillingToPhrase(mode: OwnerBillingMode | "not_set", opts?: { keyless?: boolean }): BillingPhrase {
  switch (mode) {
    case "flat_rate":
      return "in_your_plan";
    case "free":
      return "free";
    case "pay_per_use":
      return "pay_per_use";
    case "not_set":
      return opts?.keyless === true ? "free" : "pay_per_use";
  }
}

/** Map a resolved owner billing mode to an AccountKind (only Flat rate behaves as a subscription plan). */
export function ownerBillingToAccountKind(
  mode: OwnerBillingMode | "not_set",
  fallback: AccountKind | undefined,
): AccountKind | undefined {
  switch (mode) {
    case "flat_rate":
      return "subscription";
    case "pay_per_use":
      return "api";
    case "free":
      return undefined;
    case "not_set":
      return fallback;
  }
}

/** Only explicit Flat rate or Free clears billing-specific holds; Not set remains potentially billable (D-1130). */
export function ownerBillingClearsBillingHold(mode: OwnerBillingMode | "not_set"): boolean {
  return mode === "flat_rate" || mode === "free";
}

/** True when per-turn recorded cost should be zeroed (Flat rate or Free). */
export function ownerBillingZeroesCost(mode: OwnerBillingMode | "not_set"): boolean {
  return mode === "flat_rate" || mode === "free";
}
