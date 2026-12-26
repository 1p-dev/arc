/**
 * Canon fact: unified availability & eligibility verdict for a `(kind, modelRef,
 * profileId?, poolId?, caller)` query (D-1203; plan 02-availability-and-routing.md §1).
 *
 * Pure, leaf-only rules composing directly over existing canon modules:
 * - `canon/availability.ts` (preserves `registerAvailabilityFaultHook` for Class-P drills),
 * - `canon/account-kind.ts` (`"api" | "subscription" | "included"`, NEVER `"api_key"`),
 * - `canon/account-routability.ts` (`AccountPlace`, `resolveAccountRoutability`),
 * - `canon/model-routability.ts` (`ModelSwitch`, `resolveRowRoutability`),
 * - `canon/reason-policy.ts` (`REASON_POLICY`),
 * - `canon/routing-kinds.ts` (all 13 `RoutingKind`s / 11 account uses),
 * - `canon/billing-phrase.ts` (`billingPhraseOfRow`, `phraseCanBill`),
 * - `canon/owner-billing.ts` (`OwnerBillingMode`).
 *
 * Evaluation order (same across every Arc surface):
 *   1. Provider & connection facts (provider switch, connection health, served models/kinds,
 *      upstream display status, canon `accountKind`, truthful `canBill`),
 *   2. Account state (operator/agent disable, upstream disabled, auth expired, account-wide
 *      cooldown/meter limit, per-account/per-model `modelCooldowns`),
 *   3. Model & kind switches (model ignored, model off for kind, model always/never switch,
 *      account Used-for place for `accountUseOf(kind)`),
 *   4. Pool layer (membership in active pool, pool `disabledKinds`, pool flat account order),
 *   5. Billing consent (`canBill` from canon `accountKind` + `ownerBilling`; an in-plan model
 *      switched off for chat returns `disabled_model_for_kind` with `canBill: false`, never
 *      "may bill per use").
 */

import type { AccountKind } from "./account-kind.js";
import { type AccountPlace, resolveAccountRoutability } from "./account-routability.js";
import { type AccountUseRefusalReason, accountUseRefusalSentence } from "./account-use.js";
import {
  type AccountAvailability,
  type AgentDisable,
  type AvailabilityStats,
  type OperatorDisable,
  registerAvailabilityFaultHook,
  resolveAccountAvailability,
} from "./availability.js";
import { type BillingPhrase, billingPhraseOfRow, phraseCanBill } from "./billing-phrase.js";
import { type ModelSwitch, resolveRowRoutability } from "./model-routability.js";
import type { OwnerBillingMode } from "./owner-billing.js";
import { type FailoverReason, REASON_POLICY } from "./reason-policy.js";
import { ROUTING_KIND_LABELS, type RoutingKind } from "./routing-kinds.js";

export { registerAvailabilityFaultHook };

export type AvailabilityCaller = "operator" | "agent" | "automatic";

export type AvailabilityModelRef = {
  provider: string;
  model: string;
};

export type AvailabilityQuery = {
  /** Any of the 13 canon RoutingKinds (`canon/routing-kinds.ts`). */
  kind: RoutingKind;
  /** Canonical `{ provider, model }` reference. */
  modelRef: AvailabilityModelRef;
  /** Optional: evaluate one account, or all eligible accounts in the active pool. */
  profileId?: string;
  /** Optional: restrict evaluation strictly to a payer-affinity set of profile IDs. */
  allowedProfileIds?: readonly string[];
  /** Active pool id (defaults to `"default"`). */
  poolId?: string;
  caller: AvailabilityCaller;
  /**
   * What the turn asking is (Use in Arc, T-1206): `unattended` when nobody is watching it (a scheduled job, a flow, a
   * timer, a job's children), `outside` when the work came from outside (a contact, a caller, a peer, a public agent).
   * An account whose "Unattended work" or "Other people's use" switch is off answers `not_for_unattended` or
   * `not_for_others` for such a turn only. Absent: neither.
   */
  context?: AvailabilityContext;
  now?: number;
};

/** The turn facts the account-use switches read (`AvailabilityQuery.context`). */
export type AvailabilityContext = { unattended?: boolean; outside?: boolean };

/** The verdict reasons an account's use switches give (`AvailabilityAccountInput.useRefusal`). */
export type AccountUseRefusal = AccountUseRefusalReason;

export const AVAILABILITY_REASON_CODES = [
  "ready",
  "only_when_picked_account",
  "only_when_picked_model",
  "disabled_provider",
  "disabled_account",
  "disabled_upstream",
  "disabled_model_for_kind",
  "disabled_capability_for_pool",
  "not_in_pool",
  "model_not_served_by_account",
  "billing_hold",
  "cooldown_account_model",
  "cooldown_account",
  "connection_unreachable",
  "auth_expired",
  "extension_not_installed",
  "not_connected",
  "not_used_in_arc",
  "not_for_unattended",
  "not_for_others",
] as const;

export type AvailabilityReasonCode = (typeof AVAILABILITY_REASON_CODES)[number];

export type AvailabilityAccountVerdict = {
  profileId: string;
  status: AvailabilityReasonCode;
  retryAt?: number;
  canBill: boolean;
};

export type AvailabilityVerdict = {
  /** Can an automatic route/fallback/Auto pick this right now? */
  automatic: boolean;
  /** Can an explicit pick (operator or permitted agent) run this right now? */
  pickable: boolean;
  /** Is it enabled in configuration (ignoring temporary cooldowns/outages)? */
  enabled: boolean;
  /** True only when the selected account(s) can actually add to a bill. */
  canBill: boolean;
  /** Honest billing phrase (`"in_your_plan" | "included" | "free" | "pay_per_use" | "plan_can_cost_extra"`). */
  billingPhrase: BillingPhrase;
  /** Primary structured reason code and truthful human sentence. */
  reason: AvailabilityReasonCode;
  explanation: string;
  /** Earliest recovery timestamp when temporarily unavailable. */
  retryAt?: number;
  /** Ordered list of ready account profileIds in the active pool that can serve right now. */
  readyProfiles: string[];
  /** Per-account breakdown for diagnostics, pickers, and failover. */
  accounts: AvailabilityAccountVerdict[];
};

export type AvailabilityConnectionHealthInput = { healthy: true } | { healthy: false; until: number; reason?: string };

export type AvailabilityUpstreamStatus = "active" | "disabled_upstream" | "sign_in_failed" | "not_serving";

/** Gathered per-account facts handed into the pure canon evaluator. */
export type AvailabilityAccountInput = {
  profileId: string;
  provider: string;
  inPool: boolean;
  credentialState: "ok" | "expired" | "missing";
  servesKind: boolean;
  servesModel: boolean;
  connectionHealth?: AvailabilityConnectionHealthInput;
  upstreamStatus?: AvailabilityUpstreamStatus;
  stats?: AvailabilityStats;
  operatorDisable?: OperatorDisable;
  agentDisable?: AgentDisable;
  credentialExpiresAt?: number;
  /**
   * What the account's use switches refuse for this query (canon `account-use.ts`; decided by
   * `agents/auth-profiles/account-use.ts` `accountUseRefusal`, the one decider, from the query's `context`):
   * `not_used_in_arc` for every caller, kind and pool, checked before every other account reason. Absent: none.
   */
  useRefusal?: AccountUseRefusal;
  /** The account's name as the operator sees it, for the sentence that names it. */
  accountName?: string;
  /** Active per-account, per-model cooldown expiry (`ProfileUsageStats.modelCooldowns[modelId].until`). */
  modelCooldownUntil?: number;
  /** Resolved account place for `accountUseOf(kind)` (`"routable" | "not_routable" | undefined`). */
  accountPlace?: AccountPlace;
  /** True when the account can bill and is currently held for operator billing consent (`stepOpenAt` or missing `yes`). */
  billingHold?: boolean;
  /** True when every use of the account waits for the operator's answer, one that cannot bill included: no allowed model lifts it. */
  everyUseWaits?: boolean;
  /** False when the required provider extension, connection-mode attachment, or virtual-account adapter is not installed. Defaults to true when omitted. */
  extensionInstalled?: boolean;
  /** Optional plain-word hint naming the missing extension or adapter layer for `extension_not_installed`. */
  extensionHint?: string;
  accountKind: AccountKind | undefined;
  keyless?: boolean;
  chargedApart?: boolean;
  ownerBillingMode?: OwnerBillingMode;
};

/** Pure gathered inputs for `decideAvailabilityVerdict`. */
export type AvailabilityEvaluationInput = {
  query: AvailabilityQuery;
  modelKey: string;
  modelLabel?: string;
  poolName?: string;
  providerDisabled: boolean;
  poolCapabilityDisabled: boolean;
  modelIgnored: boolean;
  modelSwitch?: ModelSwitch;
  accounts: readonly AvailabilityAccountInput[];
  defaultAccountKind?: AccountKind;
  providerKeyless?: boolean;
  now: number;
};

type EvaluatedAccount = AvailabilityAccountVerdict & {
  billingPhrase: BillingPhrase;
  extensionHint?: string;
  accountName?: string;
};

const EMPTY_SET: ReadonlySet<string> = new Set();

function isActiveFuture(until: number | undefined, now: number): until is number {
  return typeof until === "number" && Number.isFinite(until) && until > now;
}

function isAuthFailureReason(reason: string | undefined): boolean {
  if (!reason) {
    return false;
  }
  if (reason === "auth" || reason === "auth_permanent" || reason === "session_expired") {
    return true;
  }
  // A vendor suspension shares auth_permanent's policy row but is no sign-in fault:
  // calling it "expired, reconnect" is the very message it exists to replace.
  if (reason === "suspended") {
    return false;
  }
  const policy = Object.hasOwn(REASON_POLICY, reason) ? REASON_POLICY[reason as FailoverReason] : undefined;
  return policy?.persistentProviderSkip === true && reason !== "no_usable_account";
}

function deriveAccountBilling(account: AvailabilityAccountInput): { billingPhrase: BillingPhrase; canBill: boolean } {
  const billingPhrase = billingPhraseOfRow({
    accountKind: account.accountKind,
    keyless: account.keyless,
    chargedApart: account.chargedApart,
    ...(account.ownerBillingMode ? { ownerBilling: account.ownerBillingMode } : {}),
  });
  return { billingPhrase, canBill: phraseCanBill(billingPhrase) };
}

function evaluateSingleAccount(
  account: AvailabilityAccountInput,
  input: AvailabilityEvaluationInput,
): EvaluatedAccount {
  const { billingPhrase, canBill } = deriveAccountBilling(account);
  const base = {
    profileId: account.profileId,
    canBill,
    billingPhrase,
    ...(account.accountName ? { accountName: account.accountName } : {}),
  };
  const now = input.now;

  // Step 0 (the account's use switches, T-1206): "Use in Arc" off is the operator's last word on the account, before
  // every other reason, for every caller, kind and pool; the unattended and others switches only for such a turn.
  if (account.useRefusal) {
    return { ...base, status: account.useRefusal };
  }

  if (!account.inPool) {
    return { ...base, status: "not_in_pool" };
  }
  // Step 1 (extension & adapter presence): an unmounted provider extension,
  // subscription attachment, or VirtualAccountAdapter fails closed before any
  // credential, disable, or cooldown check across every pool (D-1205).
  if (account.extensionInstalled === false) {
    return {
      ...base,
      status: "extension_not_installed",
      ...(account.extensionHint ? { extensionHint: account.extensionHint } : {}),
    };
  }
  if (account.credentialState === "missing") {
    return { ...base, status: "not_connected" };
  }

  // Step 2 (canon/availability.ts): operator/agent disables outrank injected faults and derived state.
  const canonAvail: AccountAvailability = resolveAccountAvailability({
    stats: account.stats,
    provider: account.provider,
    profileId: account.profileId,
    operatorDisable: account.operatorDisable,
    agentDisable: account.agentDisable,
    credentialExpiresAt: account.credentialExpiresAt,
    now,
  });

  if (canonAvail.state === "disabled" && (canonAvail.source === "operator" || canonAvail.source === "agent")) {
    return {
      ...base,
      status: "disabled_account",
      ...(canonAvail.until !== undefined ? { retryAt: canonAvail.until } : {}),
    };
  }
  if (account.upstreamStatus === "disabled_upstream") {
    return { ...base, status: "disabled_upstream" };
  }
  if (account.upstreamStatus === "sign_in_failed" || account.credentialState === "expired") {
    return { ...base, status: "auth_expired" };
  }
  if (canonAvail.state === "disabled" && canonAvail.source === "failure") {
    if (isAuthFailureReason(canonAvail.reason)) {
      return {
        ...base,
        status: "auth_expired",
        ...(canonAvail.until !== undefined ? { retryAt: canonAvail.until } : {}),
      };
    }
    if (isActiveFuture(canonAvail.until, now)) {
      return { ...base, status: "cooldown_account", retryAt: canonAvail.until };
    }
    return { ...base, status: "disabled_account" };
  }

  // Step 1 (serving & connection health): non-serving accounts fail closed before temporary holds.
  if (account.upstreamStatus === "not_serving" || !account.servesKind || !account.servesModel) {
    return { ...base, status: "model_not_served_by_account" };
  }
  if (
    account.connectionHealth &&
    !account.connectionHealth.healthy &&
    isActiveFuture(account.connectionHealth.until, now)
  ) {
    return { ...base, status: "connection_unreachable", retryAt: account.connectionHealth.until };
  }

  // Step 2 (temporary cooldowns): account-wide first, then per-account/per-model.
  if (canonAvail.state === "cooled") {
    return { ...base, status: "cooldown_account", retryAt: canonAvail.until };
  }
  if (isActiveFuture(account.modelCooldownUntil, now)) {
    return { ...base, status: "cooldown_account_model", retryAt: account.modelCooldownUntil };
  }

  // Step 3 & Step 5: model & kind switches + billing consent via canon `resolveRowRoutability`.
  const accountRoutability = resolveAccountRoutability({ kind: input.query.kind, place: account.accountPlace });
  const rowVerdict = resolveRowRoutability({
    kind: input.query.kind,
    modelKey: input.modelKey,
    accountReason: accountRoutability.routable ? undefined : accountRoutability.reason,
    accountCanBill: canBill || account.everyUseWaits === true,
    allowedModels: input.modelSwitch === "always" ? new Set([input.modelKey]) : EMPTY_SET,
    blockedModels: input.modelSwitch === "never" ? new Set([input.modelKey]) : EMPTY_SET,
  });

  if (rowVerdict.routable) {
    return { ...base, status: "ready" };
  }
  if (rowVerdict.level === "model") {
    return { ...base, status: "only_when_picked_model" };
  }
  // Only accounts that can actually bill can ever be in `billing_hold`.
  if (canBill && (rowVerdict.needsOk === true || account.billingHold === true)) {
    return { ...base, status: "billing_hold" };
  }
  return { ...base, status: "only_when_picked_account" };
}

function isTemporaryReason(reason: AvailabilityReasonCode): boolean {
  return reason === "cooldown_account_model" || reason === "cooldown_account" || reason === "connection_unreachable";
}

function isPickableStatus(status: AvailabilityReasonCode, caller: AvailabilityCaller): boolean {
  if (status === "ready" || status === "only_when_picked_account" || status === "only_when_picked_model") {
    return true;
  }
  return status === "billing_hold" && caller === "operator";
}

function pickPrimaryUnready(evaluated: readonly EvaluatedAccount[]): EvaluatedAccount | undefined {
  const firstOf = (codes: readonly AvailabilityReasonCode[]): EvaluatedAccount | undefined =>
    evaluated.find((item) => codes.includes(item.status));

  const pickable = firstOf(["only_when_picked_account", "only_when_picked_model"]);
  if (pickable) {
    return pickable;
  }
  const held = firstOf(["billing_hold"]);
  if (held) {
    return held;
  }
  const temporary = evaluated.filter((item) => isTemporaryReason(item.status));
  if (temporary.length > 0) {
    let earliest = temporary[0];
    let earliestAt = earliest.retryAt ?? Number.POSITIVE_INFINITY;
    for (let i = 1; i < temporary.length; i += 1) {
      const candidate = temporary[i];
      const at = candidate.retryAt ?? Number.POSITIVE_INFINITY;
      if (at < earliestAt) {
        earliest = candidate;
        earliestAt = at;
      }
    }
    return earliest;
  }
  return (
    firstOf(["auth_expired"]) ??
    firstOf(["not_used_in_arc"]) ??
    firstOf(["not_for_unattended"]) ??
    firstOf(["not_for_others"]) ??
    firstOf(["disabled_account"]) ??
    firstOf(["disabled_upstream"]) ??
    firstOf(["model_not_served_by_account"]) ??
    firstOf(["extension_not_installed"]) ??
    firstOf(["not_in_pool"]) ??
    firstOf(["not_connected"])
  );
}

/** Human-readable truthful explanation for any of the 20 reason codes. Never mentions billing unless `billing_hold`. */
export function formatAvailabilityExplanation(params: {
  reason: AvailabilityReasonCode;
  kind: RoutingKind;
  provider: string;
  modelLabel: string;
  poolName: string;
  billingPhrase?: BillingPhrase;
  extensionHint?: string;
  /** The account a use switch names; "This account" when unknown. */
  accountName?: string;
  /** The turn asking is an outsider's (`AvailabilityContext.outside`): a use switch's refusal gives the reason only. */
  outside?: boolean;
}): string {
  const kindLabel = ROUTING_KIND_LABELS[params.kind];
  switch (params.reason) {
    case "ready":
      return `${params.modelLabel} is ready for ${kindLabel}.`;
    case "only_when_picked_account":
      return `${params.modelLabel} is set to only when picked for ${kindLabel} on this account.`;
    case "only_when_picked_model":
      return `${params.modelLabel} is set to only when picked for ${kindLabel}.`;
    case "disabled_provider":
      return `${params.provider} is switched off.`;
    case "disabled_account":
      return `All accounts for ${params.modelLabel} are switched off.`;
    case "disabled_upstream":
      return `The account for ${params.modelLabel} is disabled in its upstream router.`;
    case "disabled_model_for_kind":
      return `${params.modelLabel} is switched off for ${kindLabel}.`;
    case "disabled_capability_for_pool":
      return `${kindLabel} is disabled in ${params.poolName}.`;
    case "not_in_pool":
      return `No account for ${params.modelLabel} is in ${params.poolName}.`;
    case "model_not_served_by_account":
      return `No account in ${params.poolName} serves ${params.modelLabel} for ${kindLabel}.`;
    case "billing_hold":
      return params.billingPhrase === "plan_can_cost_extra"
        ? `${params.modelLabel} is on a plan that can cost extra and needs your approval before automatic use for ${kindLabel}.`
        : `${params.modelLabel} can bill per use and needs your approval before automatic use for ${kindLabel}.`;
    case "cooldown_account_model":
      return `${params.modelLabel} is temporarily cooling on its accounts.`;
    case "cooldown_account":
      return `All accounts for ${params.modelLabel} are temporarily in cooldown.`;
    case "connection_unreachable":
      return `The router connection for ${params.modelLabel} is temporarily unreachable.`;
    case "auth_expired":
      return `Sign-in for ${params.modelLabel} has expired and needs to be reconnected.`;
    case "extension_not_installed":
      return params.extensionHint
        ? `${params.modelLabel} is unavailable because ${params.extensionHint}.`
        : `The extension required for ${params.modelLabel} (${params.provider}) is not installed.`;
    case "not_connected":
      return `No account is connected for ${params.provider}.`;
    case "not_used_in_arc":
    case "not_for_unattended":
    case "not_for_others":
      return accountUseRefusalSentence(params.reason, params.accountName, { outside: params.outside === true });
  }
}

/**
 * A verdict's explanation for a reader who may not know which account it is about (a sandboxed session's agent): a use
 * switch's refusal gives the reason only, as to an outsider.
 */
export function explanationWithoutAccountName(verdict: Pick<AvailabilityVerdict, "reason" | "explanation">): string {
  switch (verdict.reason) {
    case "not_used_in_arc":
    case "not_for_unattended":
    case "not_for_others":
      return accountUseRefusalSentence(verdict.reason, undefined, { outside: true });
    default:
      return verdict.explanation;
  }
}

function toBreakdown(items: readonly EvaluatedAccount[]): AvailabilityAccountVerdict[] {
  return items.map(({ profileId, status, retryAt, canBill }) => ({
    profileId,
    status,
    ...(retryAt !== undefined ? { retryAt } : {}),
    canBill,
  }));
}

function resolveDefaultBilling(
  input: AvailabilityEvaluationInput,
  accounts: readonly EvaluatedAccount[],
): {
  billingPhrase: BillingPhrase;
  canBill: boolean;
} {
  if (accounts.length > 0) {
    const primary = accounts[0];
    return { billingPhrase: primary.billingPhrase, canBill: primary.canBill };
  }
  const billingPhrase = billingPhraseOfRow({
    accountKind: input.defaultAccountKind,
    keyless: input.providerKeyless,
  });
  // No connected account can add to a bill.
  return { billingPhrase, canBill: false };
}

/** Pure 5-step availability verdict derivation over gathered inputs. */
export function decideAvailabilityVerdict(input: AvailabilityEvaluationInput): AvailabilityVerdict {
  const modelLabel = input.modelLabel?.trim() || input.query.modelRef.model;
  const poolName = input.poolName?.trim() || "Default Pool";
  const provider = input.query.modelRef.provider;

  // Global structural disables (Step 1 provider, Step 3 model off/ignored, Step 4 pool capability).
  const globalReason: AvailabilityReasonCode | undefined = input.providerDisabled
    ? "disabled_provider"
    : input.modelIgnored || input.modelSwitch === "off"
      ? "disabled_model_for_kind"
      : input.poolCapabilityDisabled
        ? "disabled_capability_for_pool"
        : undefined;

  if (globalReason) {
    const evaluated: EvaluatedAccount[] = input.accounts.map((account) => {
      const { billingPhrase, canBill } = deriveAccountBilling(account);
      const status: AvailabilityReasonCode =
        !account.inPool && globalReason !== "disabled_provider" ? "not_in_pool" : globalReason;
      return { profileId: account.profileId, status, canBill, billingPhrase };
    });
    const inPool = evaluated.filter((item) => item.status === globalReason);
    const billing = resolveDefaultBilling(input, inPool.length > 0 ? inPool : evaluated);
    return {
      automatic: false,
      pickable: false,
      enabled: false,
      canBill: billing.canBill,
      billingPhrase: billing.billingPhrase,
      reason: globalReason,
      explanation: formatAvailabilityExplanation({
        reason: globalReason,
        kind: input.query.kind,
        provider,
        modelLabel,
        poolName,
      }),
      readyProfiles: [],
      accounts: toBreakdown(evaluated),
    };
  }

  if (input.accounts.length === 0) {
    const billing = resolveDefaultBilling(input, []);
    return {
      automatic: false,
      pickable: false,
      enabled: false,
      canBill: billing.canBill,
      billingPhrase: billing.billingPhrase,
      reason: "not_connected",
      explanation: formatAvailabilityExplanation({
        reason: "not_connected",
        kind: input.query.kind,
        provider,
        modelLabel,
        poolName,
      }),
      readyProfiles: [],
      accounts: [],
    };
  }

  const evaluated = input.accounts.map((account) => evaluateSingleAccount(account, input));
  const ready = evaluated.filter((item) => item.status === "ready");
  if (ready.length > 0) {
    const primary = ready[0];
    return {
      automatic: true,
      pickable: true,
      enabled: true,
      canBill: primary.canBill,
      billingPhrase: primary.billingPhrase,
      reason: "ready",
      explanation: formatAvailabilityExplanation({
        reason: "ready",
        kind: input.query.kind,
        provider,
        modelLabel,
        poolName,
      }),
      readyProfiles: ready.map((item) => item.profileId),
      accounts: toBreakdown(evaluated),
    };
  }

  const primary = pickPrimaryUnready(evaluated) ?? evaluated[0];
  const reason = primary.status;
  const pickable = isPickableStatus(reason, input.query.caller);
  const enabled =
    reason === "only_when_picked_account" ||
    reason === "only_when_picked_model" ||
    reason === "billing_hold" ||
    isTemporaryReason(reason) ||
    reason === "auth_expired";

  // Operator explicit picks may run on pickable accounts (keeping pool order); automatic/agent stay empty.
  const readyProfiles =
    input.query.caller === "operator"
      ? evaluated.filter((item) => isPickableStatus(item.status, "operator")).map((item) => item.profileId)
      : [];

  let retryAt = primary.retryAt;
  if (reason === "disabled_account") {
    const timed = evaluated.filter((item) => item.status === "disabled_account").map((item) => item.retryAt);
    retryAt =
      timed.length > 0 && timed.every((value): value is number => typeof value === "number")
        ? Math.min(...timed)
        : undefined;
  }

  return {
    automatic: false,
    pickable,
    enabled,
    canBill: primary.canBill,
    billingPhrase: primary.billingPhrase,
    reason,
    explanation: formatAvailabilityExplanation({
      reason,
      kind: input.query.kind,
      provider,
      modelLabel,
      poolName,
      billingPhrase: primary.billingPhrase,
      ...(primary.extensionHint ? { extensionHint: primary.extensionHint } : {}),
      ...(primary.accountName ? { accountName: primary.accountName } : {}),
      ...(input.query.context?.outside === true ? { outside: true } : {}),
    }),
    ...(retryAt !== undefined ? { retryAt } : {}),
    readyProfiles,
    accounts: toBreakdown(evaluated),
  };
}
