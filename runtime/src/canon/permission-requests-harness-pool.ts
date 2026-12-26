/**
 * The `harness-pool` permission request: put an account that can bill into a coding harness's own list of accounts
 * (`gateway/harness-pool/list.ts`), put to the operator on a card in the chat. Raised only by the `harness_pools`
 * tool, whenever the operator asked for it, so it is not behind the switch for models outside routing: the card is the
 * operator's own yes on the terms, the yes billing uses take everywhere else (Frank, 2026-11-17: "anything can be put
 * if the user decides to"). An account that cannot bill needs no card: the tool adds it at once.
 *
 * Approving adds the account where the card says, with the yes recorded beside it (when, the card, how it billed); an
 * account that is gone, or bills another way than the card said, changes nothing. Until the card draws its own terms,
 * the question carries them: the account, how it bills, and that the harness then uses it by itself.
 */

import { HARNESS_NAME_PATTERN } from "../agents/harness-scope.js";
import { BILLING_PHRASE_LABELS, isBillingPhrase, phraseCanBill, type BillingPhrase } from "./billing-phrase.js";
import { harnessDisplayName, ownSignInHarnessOfProvider } from "./harnesses/index.js";
import {
  DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
  MAX_MACHINE_QUOTA_HOLD_PERCENT,
  normalizeQuotaHoldPercent,
} from "./harnesses/quota-hold.js";
import { machineSignInHarnessOfProvider } from "./machine-sign-in.js";

/** Stands for the project of an account that is in no pool, or whose pools can't be read: Arc can't tell whose it is. */
export const UNRESOLVED_ACCOUNT_PROJECT = "an unresolved project";

/**
 * What the account is, for what a person can do about it: a router's own connection has no Use in Arc switch (each
 * account synced behind it has one), nor has a sign-in held on a computer, which only its own harness runs on.
 */
export const HARNESS_POOL_ACCOUNT_FORMS = ["account", "router-connection", "computer-sign-in"] as const;
export type HarnessPoolAccountForm = (typeof HARNESS_POOL_ACCOUNT_FORMS)[number];

export type HarnessPoolRequestChange = {
  kind: "harness-pool";
  /** The harness by its routing name (`claude`, `codex`), and by the name the pages give it ("Claude Code"). */
  harness: string;
  harnessLabel: string;
  /** The account, its provider and its name as the Accounts page names it. */
  profileId: string;
  provider: string;
  label: string;
  /** How the account bills (canon billing phrase); non-billing phrases are valid when `otherProject` is set. */
  phrase: BillingPhrase;
  /** What the account is, read from its credential; absent on a card raised before it was recorded. */
  accountForm?: HarnessPoolAccountForm;
  /** Where it goes in the list, from 0; absent: the end. */
  position?: number;
  /** Which credential the account held when the card was raised (a fingerprint, never the key): another one under the same id changes nothing. */
  fingerprint?: string;
  /** Upstream service type behind a router ("claude", "codex", ...), when the account is router-derived. */
  routerType?: string;
  /** Router display name ("CLIProxyAPI"), when the account is router-derived. */
  routerLabel?: string;
  /** Cross-project refusal/confirm code when adding another project's account. */
  code?: "harness_pool_account_in_other_project";
  /** Display name of the account's project/pool (or `UNRESOLVED_ACCOUNT_PROJECT`) when adding from another project. */
  otherProject?: string;
  /** Display name of this harness's project/pool when adding from another project. */
  harnessProject?: string;
  /** Reason naming both projects when adding from another project. */
  otherProjectReason?: string;
  /** The Account Pools the account belonged to instead when the card was raised, by id: names can repeat, ids cannot. */
  otherPoolIds?: string[];
  /** The pool the harness was bound to when the card was raised, by id (`default` when none). */
  harnessPoolId?: string;
};

const FINGERPRINT = /^[a-z]+:[0-9a-f]{16}$/u;
const ID = /^[^\s]{1,200}$/u;
const POOL_ID = /^[a-z0-9][a-z0-9._-]{0,119}$/u;

function line(raw: unknown, max: number): string | undefined {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text && text.length <= max && !/[\r\n]/u.test(text) ? text : undefined;
}

/** A `harness-pool` change as the tool raises it, or the reason it is refused. */
export function normalizeHarnessPoolRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: HarnessPoolRequestChange } | { ok: false; reason: string } {
  const harness = typeof raw.harness === "string" ? raw.harness.trim() : "";
  const profileId = typeof raw.profileId === "string" ? raw.profileId.trim() : "";
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  if (!HARNESS_NAME_PATTERN.test(harness) || !ID.test(profileId) || !ID.test(provider)) {
    return {
      ok: false,
      reason: "harness is a harness's routing name, profileId an account id and provider its provider",
    };
  }
  const harnessLabel = line(raw.harnessLabel, 80);
  const label = line(raw.label, 120);
  if (!harnessLabel || !label) {
    return { ok: false, reason: "harnessLabel and label are names, one short line each" };
  }
  if (!isBillingPhrase(raw.phrase)) {
    return {
      ok: false,
      reason: "phrase is how the account bills, one that can add to a bill: an account that cannot needs no card",
    };
  }
  let code: "harness_pool_account_in_other_project" | undefined;
  if (raw.code !== undefined) {
    if (raw.code !== "harness_pool_account_in_other_project") {
      return { ok: false, reason: "code must be harness_pool_account_in_other_project when provided" };
    }
    code = raw.code;
  }
  const otherProject = raw.otherProject !== undefined ? line(raw.otherProject, 160) : undefined;
  if (raw.otherProject !== undefined && !otherProject) {
    return { ok: false, reason: "otherProject is a short project name, one line" };
  }
  const harnessProject = raw.harnessProject !== undefined ? line(raw.harnessProject, 160) : undefined;
  if (raw.harnessProject !== undefined && !harnessProject) {
    return { ok: false, reason: "harnessProject is a short project name, one line" };
  }
  const otherProjectReason = raw.otherProjectReason !== undefined ? line(raw.otherProjectReason, 400) : undefined;
  if (raw.otherProjectReason !== undefined && !otherProjectReason) {
    return { ok: false, reason: "otherProjectReason is a short single-line reason" };
  }
  const otherPoolIds = raw.otherPoolIds;
  if (
    otherPoolIds !== undefined &&
    !(
      Array.isArray(otherPoolIds) &&
      otherPoolIds.length <= 50 &&
      otherPoolIds.every((id) => typeof id === "string" && POOL_ID.test(id))
    )
  ) {
    return { ok: false, reason: "otherPoolIds are the account's pools by id" };
  }
  const harnessPoolId = raw.harnessPoolId;
  if (harnessPoolId !== undefined && !(typeof harnessPoolId === "string" && POOL_ID.test(harnessPoolId))) {
    return { ok: false, reason: "harnessPoolId is the harness's pool by id" };
  }
  const isOtherProject = Boolean(
    code || otherProject || harnessProject || otherProjectReason || otherPoolIds || harnessPoolId,
  );
  if (isOtherProject && (!otherProject || !harnessProject)) {
    return {
      ok: false,
      reason: "otherProject and harnessProject must both name the projects when adding another project's account",
    };
  }
  if (!phraseCanBill(raw.phrase) && !isOtherProject) {
    return {
      ok: false,
      reason: "phrase is how the account bills, one that can add to a bill: an account that cannot needs no card",
    };
  }
  const position = raw.position;
  if (
    position !== undefined &&
    !(typeof position === "number" && Number.isInteger(position) && position >= 0 && position < 1000)
  ) {
    return { ok: false, reason: "position is a place in the list, from 0" };
  }
  const accountForm = HARNESS_POOL_ACCOUNT_FORMS.find((form) => form === raw.accountForm);
  if (raw.accountForm !== undefined && !accountForm) {
    return { ok: false, reason: `accountForm is one of ${HARNESS_POOL_ACCOUNT_FORMS.join(", ")}` };
  }
  const fingerprint = raw.fingerprint;
  if (fingerprint !== undefined && !(typeof fingerprint === "string" && FINGERPRINT.test(fingerprint))) {
    return { ok: false, reason: "fingerprint is the fingerprint harnesses.pool.get gives" };
  }
  const routerType = raw.routerType !== undefined ? line(raw.routerType, 64) : undefined;
  if (raw.routerType !== undefined && !routerType) {
    return { ok: false, reason: "routerType is a short service name, one line" };
  }
  const routerLabel = raw.routerLabel !== undefined ? line(raw.routerLabel, 80) : undefined;
  if (raw.routerLabel !== undefined && !routerLabel) {
    return { ok: false, reason: "routerLabel is a short router name, one line" };
  }
  return {
    ok: true,
    change: {
      kind: "harness-pool",
      harness,
      harnessLabel,
      profileId,
      provider,
      label,
      phrase: raw.phrase,
      ...(accountForm ? { accountForm } : {}),
      ...(position !== undefined ? { position } : {}),
      ...(fingerprint !== undefined ? { fingerprint } : {}),
      ...(routerType ? { routerType } : {}),
      ...(routerLabel ? { routerLabel } : {}),
      ...(code ? { code } : {}),
      ...(otherProject ? { otherProject } : {}),
      ...(harnessProject ? { harnessProject } : {}),
      ...(otherProjectReason ? { otherProjectReason } : {}),
      ...(otherPoolIds !== undefined ? { otherPoolIds: [...(otherPoolIds as string[])] } : {}),
      ...(harnessPoolId !== undefined ? { harnessPoolId } : {}),
    },
  };
}

/** How the account bills, as the end of "..., which <this>". */
function billingWords(phrase: BillingPhrase): string {
  return phrase === "pay_per_use" ? "bills per use" : `is ${BILLING_PHRASE_LABELS[phrase].toLowerCase()}`;
}

/**
 * What the card can truly say of an account that is not in the harness's own pool:
 * - `own-sign-in`: held on a computer, for the harness that runs on it. The pool that pays for a chat can still refuse it.
 * - `other-harness-sign-in`: held on a computer, for another harness (`runner`), so this one can't use it.
 * - `unknown-project`: in no pool, so its project can't be told, and no pool offers it to a chat.
 * - `other-pool`: only a chat paid by a pool that has it uses it; for one that can bill, the yes given here can count
 *   there (`accountConsentedForHarnessPool`).
 */
type OutsideAccount =
  | { use: "own-sign-in" | "unknown-project" | "other-pool" }
  | { use: "other-harness-sign-in"; runner?: string };

function outsideAccount(change: HarnessPoolRequestChange): OutsideAccount | undefined {
  if (!change.otherProject) {
    return undefined;
  }
  if (change.accountForm === "computer-sign-in") {
    const provider = change.provider.toLowerCase();
    const runner = ownSignInHarnessOfProvider(provider) ?? machineSignInHarnessOfProvider(provider);
    return runner === change.harness.toLowerCase()
      ? { use: "own-sign-in" }
      : { use: "other-harness-sign-in", ...(runner ? { runner: harnessDisplayName(runner) } : {}) };
  }
  return { use: change.otherProject === UNRESOLVED_ACCOUNT_PROJECT ? "unknown-project" : "other-pool" };
}

/** Why a harness can't use a sign-in that another one runs on, as a sentence of its own. */
function cannotUseSignIn(harnessLabel: string, runner: string | undefined): string {
  return `${runner ? `Only ${runner}` : "Another harness"} runs on it, so ${harnessLabel} can't use it`;
}

/** What the change does, as the end of "Nova asks to <this>". */
export function describeHarnessPoolChangeAsked(change: HarnessPoolRequestChange): string {
  const { harnessLabel, label } = change;
  const accounts = `${harnessLabel}'s accounts`;
  const canBill = phraseCanBill(change.phrase);
  const billing = canBill ? `, which ${billingWords(change.phrase)},` : "";
  const outside = outsideAccount(change);
  switch (outside?.use) {
    case "own-sign-in":
      return `add the sign-in ${label} to ${accounts}. Chats can start on it where their account pool allows it`;
    case "other-harness-sign-in":
      return `add the sign-in ${label} to ${accounts}. ${cannotUseSignIn(harnessLabel, outside.runner)}`;
    case "unknown-project":
      return `add the account ${label}${billing} to ${accounts}. Arc can't tell which project it belongs to, and a chat paid by a pool uses only the accounts in that pool`;
    case "other-pool":
      return canBill
        ? `add the account ${label}, which ${billingWords(change.phrase)} and belongs to ${change.otherProject}, to ${accounts}, so that ${harnessLabel} can use it by itself in chats paid by a pool that has it`
        : `add the account ${label}, which belongs to ${change.otherProject}, to ${accounts}. ${harnessLabel} uses it only in chats paid by a pool that has it`;
    case undefined:
      return `add the account ${label}, which ${billingWords(change.phrase)}, to ${accounts}, so that ${harnessLabel} uses it by itself in the list's order`;
  }
}

/** What the asking agent is told of an allowed account: when it is used, never whose it is. */
function describeAllowedUse(change: HarnessPoolRequestChange): string {
  const { harnessLabel } = change;
  const billing = phraseCanBill(change.phrase) ? `; it ${billingWords(change.phrase)}` : "";
  const outside = outsideAccount(change);
  switch (outside?.use) {
    case "own-sign-in":
      return "and chats can start on it where their account pool allows it";
    case "other-harness-sign-in":
      return `but not used. ${cannotUseSignIn(harnessLabel, outside.runner)}`;
    case "unknown-project":
      return `and a chat paid by a pool uses only the accounts in that pool${billing}`;
    case "other-pool":
      return `and ${harnessLabel} can use it only in chats paid by a pool that has it${billing}`;
    case undefined:
      return `and ${harnessLabel} uses it in the list's order; it ${billingWords(change.phrase)}`;
  }
}

/** What the asking agent is told once the card is settled. */
export function describeHarnessPoolRequestOutcome(
  change: HarnessPoolRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  // Never leak another project's name back to the asking agent; only the operator's card names it.
  const fromProject = outsideAccount(change)?.use === "other-pool" ? " (from another project)" : "";
  switch (status) {
    case "approved":
      return `The operator approved your request: ${change.label}${fromProject} is in ${change.harnessLabel}'s accounts, ${describeAllowedUse(change)}. Continue the task.`;
    case "denied":
      return `The operator said no to adding ${change.label}${fromProject} to ${change.harnessLabel}'s accounts. Nothing changed. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to add ${change.label}${fromProject} to ${change.harnessLabel}'s accounts in time, so nothing changed. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}

/**
 * Plain reason returned when an agent tool call, new card, or legacy pending
 * card attempts to set or clear a harness's removed installation-wide default
 * computer (`defaultMachineId`).
 */
export const HARNESS_DEFAULT_MACHINE_REMOVED_REASON =
  "There's no default computer for a harness anymore. Set the computer on the agent itself.";

/**
 * The `harness-binding` permission request: an agent asks to change a harness's
 * global Mode 1 (`poolId`, `routingProfile`) or Mode 2 (`quotaHoldPercent`) binding.
 * Direct `harnesses.settings.set` binding mutations require trusted operator provenance;
 * agents raise this card so the operator can approve or decline the binding change in chat.
 */
export type HarnessBindingRequestChange = {
  kind: "harness-binding";
  /** The harness by its routing name (`claude`, `codex`, `antigravity`, ...). */
  harness: string;
  harnessLabel: string;
  /** Mode 1 (`endpoint-routed`): target Account Pool ID (`"default"` or named pool), or `null` to reset to Default Pool. */
  poolId?: string | null;
  /** Human display name of the target Account Pool, when binding to one. */
  poolName?: string;
  /** Mode 1 (`endpoint-routed`): target routing profile ID, or `null` to clear. */
  routingProfile?: string | null;
  /** Mode 2 (`machine-signed-in`): quota hold percentage (0 turns the hold off), or `null` for the default. */
  quotaHoldPercent?: number | null;
};

const POOL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/u;

function parseHarnessBindingBase(raw: Record<string, unknown>):
  | {
      ok: true;
      harness: string;
      harnessLabel: string;
      poolId?: string | null;
      poolName?: string;
      routingProfile?: string | null;
      quotaHoldPercent?: number | null;
    }
  | { ok: false; reason: string } {
  const harness = typeof raw.harness === "string" ? raw.harness.trim().toLowerCase() : "";
  if (!HARNESS_NAME_PATTERN.test(harness)) {
    return { ok: false, reason: "harness must be a harness's routing name" };
  }
  const harnessLabel = line(raw.harnessLabel, 80);
  if (!harnessLabel) {
    return { ok: false, reason: "harnessLabel must be a short single-line name" };
  }

  let poolId: string | null | undefined;
  if ("poolId" in raw && raw.poolId !== undefined) {
    if (raw.poolId === null || raw.poolId === "") {
      poolId = null;
    } else if (typeof raw.poolId === "string" && POOL_ID_PATTERN.test(raw.poolId.trim().toLowerCase())) {
      poolId = raw.poolId.trim().toLowerCase();
    } else {
      return { ok: false, reason: "poolId must be a valid account pool id or null" };
    }
  }
  const poolName = raw.poolName !== undefined ? line(raw.poolName, 120) : undefined;
  if (raw.poolName !== undefined && !poolName) {
    return { ok: false, reason: "poolName must be a short single-line name" };
  }

  let routingProfile: string | null | undefined;
  if ("routingProfile" in raw && raw.routingProfile !== undefined) {
    if (raw.routingProfile === null || raw.routingProfile === "") {
      routingProfile = null;
    } else {
      const normalized = line(raw.routingProfile, 120);
      if (!normalized) {
        return { ok: false, reason: "routingProfile must be a short single-line id or null" };
      }
      routingProfile = normalized;
    }
  }

  let quotaHoldPercent: number | null | undefined;
  if ("quotaHoldPercent" in raw && raw.quotaHoldPercent !== undefined) {
    if (raw.quotaHoldPercent === null) {
      quotaHoldPercent = null;
    } else {
      quotaHoldPercent = normalizeQuotaHoldPercent(raw.quotaHoldPercent);
      if (quotaHoldPercent === undefined) {
        return {
          ok: false,
          reason: `quotaHoldPercent must be an integer between 0 and ${MAX_MACHINE_QUOTA_HOLD_PERCENT}, or null for the default`,
        };
      }
    }
  }

  if (poolId !== undefined && quotaHoldPercent !== undefined) {
    return {
      ok: false,
      reason: "harness-binding cannot mix Mode 1 poolId and Mode 2 quotaHoldPercent",
    };
  }

  return {
    ok: true,
    harness,
    harnessLabel,
    ...(poolId !== undefined ? { poolId } : {}),
    ...(poolName ? { poolName } : {}),
    ...(routingProfile !== undefined ? { routingProfile } : {}),
    ...(quotaHoldPercent !== undefined ? { quotaHoldPercent } : {}),
  };
}

/** Validate and normalize a `harness-binding` request change at the boundary. */
export function normalizeHarnessBindingRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: HarnessBindingRequestChange } | { ok: false; reason: string } {
  if ("defaultMachineId" in raw && raw.defaultMachineId !== undefined) {
    return { ok: false, reason: HARNESS_DEFAULT_MACHINE_REMOVED_REASON };
  }
  const base = parseHarnessBindingBase(raw);
  if (!base.ok) {
    return base;
  }
  if (base.poolId === undefined && base.routingProfile === undefined && base.quotaHoldPercent === undefined) {
    return {
      ok: false,
      reason: "harness-binding must include at least one of poolId, routingProfile, or quotaHoldPercent",
    };
  }
  return {
    ok: true,
    change: {
      kind: "harness-binding",
      harness: base.harness,
      harnessLabel: base.harnessLabel,
      ...(base.poolId !== undefined ? { poolId: base.poolId } : {}),
      ...(base.poolName ? { poolName: base.poolName } : {}),
      ...(base.routingProfile !== undefined ? { routingProfile: base.routingProfile } : {}),
      ...(base.quotaHoldPercent !== undefined ? { quotaHoldPercent: base.quotaHoldPercent } : {}),
    },
  };
}

/**
 * Restore-only normalization for a persisted pending `harness-binding` record
 * saved before `defaultMachineId` was removed (or already stripped to a no-op
 * pending record across a second restart). Strips `defaultMachineId` from the
 * restored change and returns the pre-removal `legacyAsked` wording so the
 * pending-store tamper check can verify the persisted record before rewriting it.
 */
export function normalizeStoredLegacyHarnessBindingChange(
  raw: Record<string, unknown>,
): { ok: true; change: HarnessBindingRequestChange; legacyAsked?: string } | { ok: false; reason: string } {
  const base = parseHarnessBindingBase(raw);
  if (!base.ok) {
    return base;
  }

  let legacyDefaultMachineId: string | null | undefined;
  if ("defaultMachineId" in raw && raw.defaultMachineId !== undefined) {
    if (base.poolId !== undefined) {
      return {
        ok: false,
        reason: "harness-binding cannot mix Mode 1 poolId and Mode 2 defaultMachineId",
      };
    }
    if (raw.defaultMachineId === null || raw.defaultMachineId === "") {
      legacyDefaultMachineId = null;
    } else {
      const normalized = line(raw.defaultMachineId, 200);
      if (!normalized) {
        return { ok: false, reason: "defaultMachineId must be a short single-line node id or null" };
      }
      legacyDefaultMachineId = normalized;
    }
  }

  const change: HarnessBindingRequestChange = {
    kind: "harness-binding",
    harness: base.harness,
    harnessLabel: base.harnessLabel,
    ...(base.poolId !== undefined ? { poolId: base.poolId } : {}),
    ...(base.poolName ? { poolName: base.poolName } : {}),
    ...(base.routingProfile !== undefined ? { routingProfile: base.routingProfile } : {}),
    ...(base.quotaHoldPercent !== undefined ? { quotaHoldPercent: base.quotaHoldPercent } : {}),
  };

  if (legacyDefaultMachineId !== undefined) {
    const legacyParts = bindingSummaryParts(change, legacyDefaultMachineId);
    return {
      ok: true,
      change,
      legacyAsked: `change ${change.harnessLabel}'s binding to ${legacyParts.join(" and ")}`,
    };
  }

  // Already-stripped no-op pending record restored after a subsequent restart.
  return { ok: true, change };
}

function bindingSummaryParts(change: HarnessBindingRequestChange, legacyDefaultMachineId?: string | null): string[] {
  const parts: string[] = [];
  if (change.poolId !== undefined) {
    if (change.poolId === null || change.poolId === "default") {
      parts.push("bind its account pool to Default Pool");
    } else {
      parts.push(
        `bind its account pool to ${change.poolName ? `${change.poolName} (${change.poolId})` : change.poolId}`,
      );
    }
  }
  if (change.routingProfile !== undefined) {
    parts.push(
      change.routingProfile === null
        ? "clear its routing profile"
        : `set its routing profile to ${change.routingProfile}`,
    );
  }
  if (legacyDefaultMachineId !== undefined) {
    parts.push(
      legacyDefaultMachineId === null
        ? "clear its default machine"
        : `set its default machine to ${legacyDefaultMachineId}`,
    );
  }
  if (change.quotaHoldPercent !== undefined) {
    parts.push(
      change.quotaHoldPercent === null
        ? `put its quota hold back on the default, ${DEFAULT_MACHINE_QUOTA_HOLD_PERCENT}% left`
        : change.quotaHoldPercent === 0
          ? "turn its quota hold off, so it may use the whole quota"
          : `hold its starts at ${change.quotaHoldPercent}% quota left`,
    );
  }
  return parts;
}

function bindingSummary(change: HarnessBindingRequestChange): string {
  return bindingSummaryParts(change).join(" and ");
}

/** What a `harness-binding` change asks for, as the end of "Nova asks to <this>". */
export function describeHarnessBindingChangeAsked(change: HarnessBindingRequestChange): string {
  const summary = bindingSummary(change);
  return summary
    ? `change ${change.harnessLabel}'s binding to ${summary}`
    : `make no binding change to ${change.harnessLabel}`;
}

/** What the asking agent is told once a `harness-binding` card is settled. */
export function describeHarnessBindingRequestOutcome(
  change: HarnessBindingRequestChange,
  status: "approved" | "denied" | "expired",
  outcomeData?: Record<string, unknown>,
): string {
  const summary = bindingSummary(change);
  switch (status) {
    case "approved":
      if (outcomeData?.noOp === true || !summary) {
        const reason =
          typeof outcomeData?.reason === "string" && outcomeData.reason.trim()
            ? outcomeData.reason.trim()
            : HARNESS_DEFAULT_MACHINE_REMOVED_REASON;
        return `Nothing changed: ${reason} Continue the task.`;
      }
      return `The operator approved changing ${change.harnessLabel}'s binding to ${summary}. It applies from the next request. Continue the task.`;
    case "denied":
      return summary
        ? `The operator declined changing ${change.harnessLabel}'s binding to ${summary}. Nothing changed. Continue the task.`
        : `The operator declined the binding request for ${change.harnessLabel}. Nothing changed. Continue the task.`;
    case "expired":
      return summary
        ? `Nobody answered the request to change ${change.harnessLabel}'s binding to ${summary} in time, so nothing changed. Continue the task, and ask again only if you still need it.`
        : `Nobody answered the binding request for ${change.harnessLabel} in time, so nothing changed. Continue the task.`;
  }
}
