/**
 * UI copy of the owner-set router/custom connection billing canon
 * (`runtime/src/canon/owner-billing.ts`), pinned by
 * `runtime/src/canon/owner-billing.ui-parity.test.ts`.
 *
 * Imports nothing so the parity test can load it directly.
 */

export const OWNER_BILLING_MODES = ["pay_per_use", "flat_rate", "free"] as const;
export type OwnerBillingMode = (typeof OWNER_BILLING_MODES)[number];
export type OwnerBillingChoice = OwnerBillingMode | "not_set";

export const OWNER_BILLING_BY_OPERATOR = "operator" as const;
/** An agent's confirmed call (the `providers` tool's set_billing); the entry names the confirming session. */
export const OWNER_BILLING_BY_AGENT = "agent" as const;
export const OWNER_BILLING_MAX_SESSION_LENGTH = 512;
export const OWNER_BILLING_MAX_REASON_LENGTH = 500;

export const OWNER_BILLING_MODE_LABELS: Readonly<Record<OwnerBillingChoice, string>> = {
  not_set: "Not set",
  pay_per_use: "Pay per use",
  flat_rate: "Flat rate",
  free: "Free",
};

export const OWNER_BILLING_MODE_DESCRIPTIONS: Readonly<Record<OwnerBillingChoice, string>> = {
  not_set: "Treated as Pay per use; approval cards and billing holds still apply.",
  pay_per_use: "Billed per use; approval cards and billing holds apply.",
  flat_rate: "Behaves like a plan (shown as In your plan on model rows); no approval cards, can lead a chain.",
  free: "Costs nothing; no approval cards, can lead a chain.",
};

export type OwnerBillingEntry = {
  mode: OwnerBillingMode;
  by: typeof OWNER_BILLING_BY_OPERATOR | typeof OWNER_BILLING_BY_AGENT;
  at: string;
  /** The confirming session's key, on an agent's entry. */
  session?: string;
  /** The agent's why, on an agent's entry. */
  reason?: string;
  /**
   * The operator allowed it on a card (`by: "agent"` only). An agent's Flat rate or Free is written only with it: those
   * clear holds and read as costing nothing, which is the operator's yes to give.
   */
  allowedBy?: "operator";
};

/** An agent's Not set on the connection default: who cleared it, when and why. */
export type OwnerBillingCleared = { by: typeof OWNER_BILLING_BY_AGENT; at: string; session: string; reason?: string };

export type OwnerBillingView = {
  configurable: true;
  default?: OwnerBillingEntry;
  models: Record<string, OwnerBillingEntry>;
  /** An agent's Not set, while the default stays unset. */
  cleared?: OwnerBillingCleared;
};

function parseCleared(raw: unknown): OwnerBillingCleared | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { by, at, session, reason } = raw as Record<string, unknown>;
  if (by !== OWNER_BILLING_BY_AGENT || typeof at !== "string" || !Number.isFinite(Date.parse(at))) return undefined;
  const confirmedIn = boundedText(session, OWNER_BILLING_MAX_SESSION_LENGTH);
  if (!confirmedIn) return undefined;
  const why = boundedText(reason, OWNER_BILLING_MAX_REASON_LENGTH);
  return { by: OWNER_BILLING_BY_AGENT, at, session: confirmedIn, ...(why ? { reason: why } : {}) };
}

export function isOwnerBillingMode(value: unknown): value is OwnerBillingMode {
  return typeof value === "string" && (OWNER_BILLING_MODES as readonly string[]).includes(value);
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return trimmed;
}

function parseEntry(raw: unknown): OwnerBillingEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { mode, by, at, session, reason, allowedBy } = raw as Record<string, unknown>;
  if (!isOwnerBillingMode(mode) || typeof at !== "string" || !Number.isFinite(Date.parse(at))) return undefined;
  if (by === OWNER_BILLING_BY_OPERATOR) return { mode, by: OWNER_BILLING_BY_OPERATOR, at };
  if (by !== OWNER_BILLING_BY_AGENT) return undefined;
  const confirmedIn = boundedText(session, OWNER_BILLING_MAX_SESSION_LENGTH);
  if (!confirmedIn) return undefined;
  const why = boundedText(reason, OWNER_BILLING_MAX_REASON_LENGTH);
  return {
    mode,
    by: OWNER_BILLING_BY_AGENT,
    at,
    session: confirmedIn,
    ...(why ? { reason: why } : {}),
    ...(allowedBy === OWNER_BILLING_BY_OPERATOR ? { allowedBy: OWNER_BILLING_BY_OPERATOR } : {}),
  };
}

/** Who set an entry, as the owner reads it: "you", "an agent, allowed by you" or "an agent, confirmed". */
export function ownerBillingSetByWords(entry: Pick<OwnerBillingEntry, "by" | "allowedBy">): string {
  if (entry.by !== OWNER_BILLING_BY_AGENT) return "you";
  return entry.allowedBy === OWNER_BILLING_BY_OPERATOR ? "an agent, allowed by you" : "an agent, confirmed";
}

/** Parse the `ownerBilling` field from an `onboard.status` account row. */
export function parseOwnerBillingView(raw: unknown): OwnerBillingView | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.configurable !== true) return undefined;
  const defaultEntry = parseEntry(record.default);
  const models: Record<string, OwnerBillingEntry> = {};
  if (record.models && typeof record.models === "object" && !Array.isArray(record.models)) {
    for (const [key, value] of Object.entries(record.models as Record<string, unknown>)) {
      const entry = parseEntry(value);
      if (key.trim() && entry) {
        models[key] = entry;
      }
    }
  }
  const cleared = defaultEntry ? undefined : parseCleared(record.cleared);
  return {
    configurable: true,
    ...(defaultEntry ? { default: defaultEntry } : {}),
    models,
    ...(cleared ? { cleared } : {}),
  };
}

/** Find a per-model override entry matching `modelId` (exact, then case-insensitive). */
export function findModelOverride(view: OwnerBillingView | undefined, modelId: string): OwnerBillingEntry | undefined {
  if (!view) return undefined;
  const trimmed = modelId.trim();
  if (!trimmed) return undefined;
  if (Object.hasOwn(view.models, trimmed)) return view.models[trimmed];
  const lower = trimmed.toLowerCase();
  for (const [key, entry] of Object.entries(view.models)) {
    if (key.trim().toLowerCase() === lower) return entry;
  }
  return undefined;
}

/** Short status line for the Accounts page row, matching `agentUseStatusLine` style. */
export function ownerBillingStatusLine(view: OwnerBillingView, now: number = Date.now()): string {
  const mode: OwnerBillingChoice = view.default?.mode ?? "not_set";
  const overrideCount = Object.keys(view.models).length;
  const overrideSuffix =
    overrideCount === 0 ? "" : overrideCount === 1 ? " · 1 model overridden" : ` · ${overrideCount} models overridden`;
  if (!view.default) {
    return view.cleared
      ? `Not set (treated as Pay per use) · cleared by an agent, confirmed${overrideSuffix}`
      : `Not set (treated as Pay per use)${overrideSuffix}`;
  }
  const atMs = Date.parse(view.default.at);
  const when = Number.isFinite(atMs) ? formatRelativeDate(atMs, now) : "";
  const setBy = `Set to ${OWNER_BILLING_MODE_LABELS[mode]} by ${ownerBillingSetByWords(view.default)}`;
  const byLine = when ? `${setBy} · ${when}` : setBy;
  return `${byLine}${overrideSuffix}`;
}

function formatRelativeDate(atMs: number, now: number): string {
  const diffSec = Math.max(0, Math.floor((now - atMs) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const d = new Date(atMs);
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** Who set one per-model setting, for its row: "Set by you", "Set by an agent, allowed by you", with the agent's why. */
export function ownerBillingModelSetter(entry: OwnerBillingEntry): { text: string; title?: string } {
  const text = `Set by ${ownerBillingSetByWords(entry)}`;
  return entry.by === OWNER_BILLING_BY_AGENT && entry.reason ? { text, title: entry.reason } : { text };
}
