/**
 * The `account-billing` permission request (T-d2857f130598, review-693 fix (a)): an agent asks the operator to set how
 * a router or custom connection bills in a way that stops it counting as able to bill (Flat rate or Free, for the
 * connection or one model, or dropping per-model settings under such a default). That clears approval cards and
 * billing holds and zeroes recorded cost, which is the operator's yes to give, so it is put to them on a card in the
 * chat that asked, with Allow and Not now. Raised only by the `providers` tool's set_billing; Pay per use and Not set
 * stay on the agent's own confirm.
 *
 * The card carries a digest of the account's billing setting as it was shown. At Allow the gateway reads it again
 * (`gateway/owner-billing/request.ts`): when it is not the same, nothing is written and the card says it changed.
 */

export const ACCOUNT_BILLING_MODES = ["pay_per_use", "flat_rate", "free", "not_set"] as const;
export type AccountBillingMode = (typeof ACCOUNT_BILLING_MODES)[number];

const MODE_LABELS: Readonly<Record<AccountBillingMode, string>> = {
  pay_per_use: "Pay per use",
  flat_rate: "Flat rate",
  free: "Free",
  not_set: "Not set",
};

export type AccountBillingRequestChange = {
  kind: "account-billing";
  /** The account, its provider, and its name as Accounts names it. */
  profileId: string;
  provider: string;
  label: string;
  /** The new setting; left out when the card only drops per-model settings. */
  mode?: AccountBillingMode;
  /** One model's setting instead of the connection's. */
  modelId?: string;
  /** Drops every per-model setting, so those models bill as the connection does. */
  clearModelOverrides?: true;
  /** How many per-model settings that drops, as shown. */
  overrides?: number;
  /** How it bills now, as shown (the model's setting, else the connection's). */
  before: AccountBillingMode;
  /** sha256 of the account's whole billing setting as shown: the same at Allow, or nothing is written. */
  digest: string;
  /**
   * Derived sign-in accounts behind a router connection that have no setting of their own and will inherit this
   * change (e.g. `a1 Claude`, `a2 Antigravity`), so the operator sees every account the Allow covers (review-813 P2-2).
   */
  inheritingAccounts?: string[];
};

const DIGEST = /^[0-9a-f]{64}$/u;
const ID = /^[^\s]{1,200}$/u;
const MODEL = /^[^\r\n]{1,256}$/u;
const INHERITING_ACCOUNT = /^[^\r\n]{1,60}$/u;
const MAX_INHERITING_ACCOUNTS = 64;

function isMode(value: unknown): value is AccountBillingMode {
  return typeof value === "string" && (ACCOUNT_BILLING_MODES as readonly string[]).includes(value);
}

/** An `account-billing` change as the tool raises it, or the reason it is refused. */
export function normalizeAccountBillingRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: AccountBillingRequestChange } | { ok: false; reason: string } {
  const profileId = typeof raw.profileId === "string" ? raw.profileId.trim() : "";
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!ID.test(profileId) || !ID.test(provider)) {
    return { ok: false, reason: "profileId and provider are an account id and its provider id" };
  }
  if (!label || label.length > 120 || /[\r\n]/u.test(label)) {
    return { ok: false, reason: "label is the account's name, one short line" };
  }
  if (raw.mode !== undefined && !isMode(raw.mode)) {
    return { ok: false, reason: `mode is one of ${ACCOUNT_BILLING_MODES.join(", ")}` };
  }
  if (!isMode(raw.before)) {
    return { ok: false, reason: `before is one of ${ACCOUNT_BILLING_MODES.join(", ")}` };
  }
  if (typeof raw.digest !== "string" || !DIGEST.test(raw.digest)) {
    return { ok: false, reason: "digest is the digest of the account's billing as shown" };
  }
  const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : undefined;
  if (modelId !== undefined && !MODEL.test(modelId)) {
    return { ok: false, reason: "modelId is a model id, one line" };
  }
  const clear = raw.clearModelOverrides === true;
  if (modelId && clear) {
    return { ok: false, reason: "a card sets one model or drops the per-model settings, not both" };
  }
  if (raw.mode === undefined && !clear) {
    return { ok: false, reason: "a card sets a mode or drops the per-model settings" };
  }
  if (modelId && raw.mode === undefined) {
    return { ok: false, reason: "a model's card sets a mode" };
  }
  const overrides =
    typeof raw.overrides === "number" && Number.isInteger(raw.overrides) && raw.overrides >= 0 && raw.overrides <= 1000
      ? raw.overrides
      : undefined;
  let inheritingAccounts: string[] | undefined;
  if (raw.inheritingAccounts !== undefined) {
    if (!Array.isArray(raw.inheritingAccounts) || raw.inheritingAccounts.length > MAX_INHERITING_ACCOUNTS) {
      return { ok: false, reason: "inheritingAccounts is a short list of sign-in accounts behind the router" };
    }
    const normalized: string[] = [];
    for (const entry of raw.inheritingAccounts) {
      const text = typeof entry === "string" ? entry.trim() : "";
      if (!text || !INHERITING_ACCOUNT.test(text)) {
        return { ok: false, reason: "each inheritingAccounts entry is one short line" };
      }
      normalized.push(text);
    }
    if (normalized.length > 0) {
      inheritingAccounts = normalized;
    }
  }
  return {
    ok: true,
    change: {
      kind: "account-billing",
      profileId,
      provider,
      label,
      ...(isMode(raw.mode) ? { mode: raw.mode } : {}),
      ...(modelId ? { modelId } : {}),
      ...(clear ? { clearModelOverrides: true as const } : {}),
      ...(overrides !== undefined ? { overrides } : {}),
      before: raw.before,
      digest: raw.digest,
      ...(inheritingAccounts ? { inheritingAccounts } : {}),
    },
  };
}

/** Shared wording for the router sign-in accounts that follow a router row's billing change (review-813 P2-2). */
export function formatInheritingRouterAccountsNote(accounts: readonly string[] | undefined): string {
  if (!accounts || accounts.length === 0) {
    return "";
  }
  const n = accounts.length;
  return `and the ${n === 1 ? "1 sign-in account" : `${n} sign-in accounts`} behind it that ${n === 1 ? "has" : "have"} no setting of ${n === 1 ? "its" : "their"} own (${accounts.join(", ")}); API-key accounts stay as they are`;
}

/** What it does, as the end of "... to <this>": "set how cliproxy bills from Not set to Flat rate". */
function whatWords(change: AccountBillingRequestChange): string {
  const parts: string[] = [];
  const subject = change.modelId ? `${change.modelId} on ${change.label}` : change.label;
  if (change.mode) {
    parts.push(`set how ${subject} bills from ${MODE_LABELS[change.before]} to ${MODE_LABELS[change.mode]}`);
  }
  if (change.clearModelOverrides) {
    const n = change.overrides ?? 0;
    parts.push(
      `drop ${change.label}'s ${n === 1 ? "1 per-model setting" : `${n} per-model settings`}, so those models bill as the connection does`,
    );
  }
  const base = parts.join(", and ");
  const inheriting = formatInheritingRouterAccountsNote(change.inheritingAccounts);
  return inheriting ? `${base}, ${inheriting}` : base;
}

/** What the change does, as the end of "Nova asks to <this>". */
export function describeAccountBillingChangeAsked(change: AccountBillingRequestChange): string {
  return `${whatWords(change)}. That stops it counting as able to bill: no approval cards or billing holds for it, and its recorded cost reads zero. It switches no use on or off`;
}

/** What the asking agent is told once the card is settled. */
export function describeAccountBillingRequestOutcome(
  change: AccountBillingRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  const what = whatWords(change);
  switch (status) {
    case "approved":
      return `The operator allowed your request to ${what}. It is set, and Accounts shows it as set by an agent, allowed by the operator. Continue the task.`;
    case "denied":
      return `The operator said no to your request to ${what}. Nothing changed. Continue the task without it.`;
    case "expired":
      return `Nobody answered your request to ${what} in time, so nothing changed. Continue the task without it, and ask again only if you still need it.`;
  }
}
