/**
 * `providers` action=set_billing (T-d2857f130598): the agent equivalent of the billing setting on Accounts (A-1129-01,
 * D-1130) for a router or custom connection, connection-wide or for one model. Frank's rule is "don't lock agents
 * down; confirm instead", and billing decides what can cost money, so every call asks first. Who answers depends on
 * the money (review-693, fix (a)):
 *
 * - A change that makes something stop counting as able to bill (Flat rate or Free, for the connection or a model,
 *   or dropping per-model settings under such a default) clears approval cards and billing holds, so it is the
 *   operator's yes: it raises the `account-billing` card in the chat, with Allow and Not now, and nothing is written
 *   before Allow (`gateway/owner-billing/request.ts`). The agent's own confirm token never stands in for it.
 * - Pay per use and Not set only add holds: the first call answers `confirm_required` with a token bound to this call
 *   and to the account's whole billing setting as it stands, so a change made in between asks again. The same call
 *   with `confirm` and `reason` sets it ("by an agent, confirmed").
 * - Refused for a sandboxed session.
 * - It writes through the page's own server path (`gateway/owner-billing/apply.ts`): the same params check, the
 *   same eligibility and bounds, the same store writer, cache flush and log line.
 * - Billing never changes an account's place: no use is switched on or off by it (D-1130).
 */

import { authProfileDisplayName } from "../../canon/account-name.js";
import {
  OWNER_BILLING_MODE_LABELS,
  type OwnerBillingEntry,
  type OwnerBillingMode,
  isOwnerBillingMode,
} from "../../canon/owner-billing.js";
import { formatInheritingRouterAccountsNote } from "../../canon/permission-requests-billing.js";
import { formatToolAccountName, providerFromProfileId } from "../../canon/provider-account-subject.js";
import {
  applyConnectionBilling,
  applyModelBilling,
  type OwnerBillingApplyDeps,
  type OwnerBillingChange,
  ownerBillingChangeNeedsOperator,
  ownerBillingDigest,
} from "../../gateway/owner-billing/apply.js";
import { storedAccountIdentityForProfile } from "../auth-profiles/accounts.js";
import { accountOwnerBillingView, routerBillingInheritingAccounts } from "../auth-profiles/owner-billing.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { factsConfirm } from "../confirm/facts-confirm.js";
import { resolveProviderDisplay } from "../providers/provider-display.js";
import { askForAccess } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";

export const PROVIDERS_SET_BILLING_CONFIRM_KIND = "providers:set-billing";

const SANDBOXED = "providers action=set_billing is not available to a sandboxed session.";

const BILLING_CHOICES = ["pay_per_use", "flat_rate", "free", "not_set"] as const;

export type SetBillingToolContext = {
  sessionKey: string;
  runId: string;
  agentId: string;
  sandboxed?: boolean;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

export type SetBillingDeps = OwnerBillingApplyDeps & {
  read?: typeof loadAuthProfileStore;
  now?: () => number;
  ask?: typeof askForAccess;
};

function readViaLabel(credential: unknown): string | undefined {
  if (!credential || typeof credential !== "object") {
    return undefined;
  }
  const via = (credential as { via?: unknown }).via;
  if (!via || typeof via !== "object" || Array.isArray(via)) {
    return undefined;
  }
  const label = (via as { label?: unknown }).label;
  return typeof label === "string" && label.trim() ? label.trim() : undefined;
}

/** The account's display label for approval cards: human display name + `via <label>` for `:via:` profiles. */
export function formatSetBillingAccountName(
  profileId: string,
  provider: string,
  display?: { accountName?: string; email?: string; viaLabel?: string },
): string {
  return formatToolAccountName({
    profileId,
    provider,
    providerDisplayName: resolveProviderDisplay(provider).name,
    accountName: display?.accountName,
    email: display?.email,
    viaLabel: display?.viaLabel,
  });
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function label(mode: OwnerBillingMode | "not_set"): string {
  return OWNER_BILLING_MODE_LABELS[mode];
}

/** What a choice does, in the words the Accounts page's selector says it. */
function effectOf(mode: OwnerBillingMode | "not_set"): string {
  switch (mode) {
    case "flat_rate":
      return "Flat rate reads In your plan: no approval cards or billing holds for it, it can lead a chain, and its recorded cost is zero";
    case "free":
      return "Free costs nothing: no approval cards or billing holds for it, it can lead a chain, and its recorded cost is zero";
    case "pay_per_use":
      return "Pay per use bills per use: approval cards and billing holds apply";
    case "not_set":
      return "Not set is treated as Pay per use: approval cards and billing holds still apply";
  }
}

function modeOf(entry: OwnerBillingEntry | undefined): OwnerBillingMode | "not_set" {
  return entry?.mode ?? "not_set";
}

function findModelEntry(models: Record<string, OwnerBillingEntry>, modelId: string): OwnerBillingEntry | undefined {
  if (Object.hasOwn(models, modelId)) {
    return models[modelId];
  }
  const lower = modelId.toLowerCase();
  return Object.entries(models).find(([key]) => key.trim().toLowerCase() === lower)?.[1];
}

export async function executeSetBilling(
  params: Record<string, unknown>,
  ctx: SetBillingToolContext,
  deps: SetBillingDeps = {},
) {
  if (ctx.sandboxed) {
    return err("sandboxed", SANDBOXED);
  }
  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  const billing = typeof params.billing === "string" ? params.billing.trim() : "";
  const modelId = typeof params.modelId === "string" ? params.modelId.trim() : "";
  const clearModelOverrides = params.clearModelOverrides === true;
  if (!profileId || (!billing && !clearModelOverrides)) {
    return err(
      "invalid_params",
      "set_billing needs `profileId` (a router or custom account from action=list) and `billing` (pay_per_use, flat_rate, free, or not_set to clear it); `modelId` sets it for one model only; `clearModelOverrides: true` drops every per-model setting.",
    );
  }
  if (billing && !(BILLING_CHOICES as readonly string[]).includes(billing)) {
    return err("invalid_params", `billing must be one of ${BILLING_CHOICES.join(", ")}.`);
  }
  if (modelId && clearModelOverrides) {
    return err("invalid_params", "Pass `modelId` or `clearModelOverrides`, not both.");
  }
  if (modelId && !billing) {
    return err("invalid_params", "A per-model setting needs `billing`.");
  }
  const wanted: OwnerBillingMode | "not_set" | undefined = billing
    ? isOwnerBillingMode(billing)
      ? billing
      : "not_set"
    : undefined;

  const store = (deps.read ?? loadAuthProfileStore)();
  const view = accountOwnerBillingView(store, profileId);
  const ownView = accountOwnerBillingView(store, profileId, { inherit: false });
  if (!view) {
    // The same refusals the page's path gives, before a confirm is spent on them.
    const known = Boolean(store.profiles[profileId]);
    return known
      ? err(
          "not_configurable",
          `${profileId} is not a router or custom connection, so its billing is not set here: it bills as its provider says.`,
        )
      : err("unknown_account", `No account "${profileId}". Use action=list to see the account ids.`);
  }
  const overrides = Object.keys(view.models);
  const settingNow = modelId ? findModelEntry(view.models, modelId) : view.default;
  const before = modeOf(settingNow);
  const sameMode = wanted === undefined || wanted === before;
  if (sameMode && (!clearModelOverrides || overrides.length === 0)) {
    return {
      status: "ok",
      profileId,
      ...(modelId ? { modelId } : {}),
      billing: label(before),
      note: `${profileId}${modelId ? ` for ${modelId}` : ""} already bills as ${label(before)}. Nothing to change.`,
    };
  }

  const scope = modelId ? `${profileId} for the model ${modelId}` : profileId;
  const mode = wanted === undefined || sameMode ? undefined : wanted === "not_set" ? null : wanted;
  const change: OwnerBillingChange = {
    profileId,
    ...(mode !== undefined ? { mode } : {}),
    ...(modelId ? { modelId } : {}),
    ...(clearModelOverrides ? { clearModelOverrides: true } : {}),
  };
  const inheritingAccounts = routerBillingInheritingAccounts(store, profileId, modelId || undefined).map(
    (entry) => `${entry.prefix} ${entry.service}`,
  );
  // Every read of the setting by the token or the card: the whole account's billing as shown.
  const digest = ownerBillingDigest(profileId, view);
  // Check both effective and own-only views so an inherited Flat rate never lets an agent write an own Free or
  // per-model Flat rate onto a derived account without the operator's approval card (review-813 P2-1).
  if (
    ownerBillingChangeNeedsOperator(view, change) ||
    (ownView ? ownerBillingChangeNeedsOperator(ownView, change) : false)
  ) {
    const effectiveBefore = modeOf(settingNow ?? (modelId ? view.default : undefined));
    const credential = store.profiles[profileId]; // secret-scan-ok -- metadata only
    return await askOperator(params, ctx, deps, {
      profileId,
      modelId,
      wanted,
      sameMode,
      effectiveBefore,
      clearModelOverrides,
      overrides,
      digest,
      scope,
      inheritingAccounts,
      accountName: authProfileDisplayName(credential),
      email: storedAccountIdentityForProfile(store, profileId)?.email,
      viaLabel: readViaLabel(credential),
    });
  }
  const changes: string[] = [];
  if (!sameMode && wanted !== undefined) {
    changes.push(`set how ${scope} bills from ${label(before)} to ${label(wanted)} (${effectOf(wanted)})`);
  }
  if (clearModelOverrides && overrides.length > 0) {
    changes.push(
      `drop its ${overrides.length} per-model setting${overrides.length === 1 ? "" : "s"} (${overrides.join(", ")}), so those models bill as the connection does`,
    );
  }
  const inheritingNote = formatInheritingRouterAccountsNote(inheritingAccounts);
  const what = inheritingNote ? `${changes.join(", and ")}, ${inheritingNote}` : changes.join(", and ");
  const verdict = factsConfirm(
    {
      kind: PROVIDERS_SET_BILLING_CONFIRM_KIND,
      confirm: toolCallConfirmOf("providers", params),
      sessionKey: ctx.sessionKey,
      runId: ctx.runId,
      // The setting as the agent was shown it: a change on the page in between asks again.
      fingerprint: digest,
      facts: `${what}. Billing decides what can cost money; it never switches a use on or off`,
      summary: what,
      intent: "set it",
      why: "you are changing how this connection bills",
      factsChanged: "the billing setting changed since that token was issued; read action=list again",
      data: {
        profileId,
        ...(modelId ? { modelId } : {}),
        before: label(before),
        ...(wanted !== undefined ? { after: label(wanted) } : {}),
        ...(clearModelOverrides ? { clearedModelOverrides: overrides.length } : {}),
        ...(inheritingAccounts.length > 0 ? { inheritingAccounts } : {}),
      },
    },
    (deps.now ?? Date.now)(),
  );
  if (!verdict.ok) {
    return err(verdict.error, verdict.message);
  }
  const setBy = { by: "agent" as const, session: ctx.sessionKey || `agent:${ctx.agentId}`, reason: verdict.reason };
  const applyDeps = { ...deps, readView: () => view, readOwnView: () => ownView };
  const applied = modelId
    ? await applyModelBilling({ profileId, modelId, mode: mode ?? null }, setBy, applyDeps)
    : await applyConnectionBilling(
        {
          profileId,
          ...(mode !== undefined ? { mode } : {}),
          ...(clearModelOverrides ? { clearModelOverrides: true } : {}),
        },
        setBy,
        applyDeps,
      );
  if (!applied.ok) {
    return err("not_set", `${scope}'s billing was not changed: ${applied.error.message}`);
  }
  verdict.recordConfirmed();
  const after = modelId
    ? modeOf(findModelEntry(applied.ownerBilling.models, modelId))
    : modeOf(applied.ownerBilling.default);
  return {
    status: "ok",
    profileId,
    ...(modelId ? { modelId } : {}),
    billing: label(after),
    ownerBilling: applied.ownerBilling,
    note: `${scope} now bills as ${label(after)}${clearModelOverrides && overrides.length > 0 ? ", with no per-model settings" : ""}. Accounts shows it as set by an agent, confirmed. Its uses stay where they were: billing never switches one on or off.`,
  };
}

/**
 * Flat rate or Free from an agent: the operator's yes on a card in this chat (`account-billing`), never the agent's
 * own token. The card carries the setting's digest; Allow writes nothing if it changed since.
 */
async function askOperator(
  params: Record<string, unknown>,
  ctx: SetBillingToolContext,
  deps: SetBillingDeps,
  facts: {
    profileId: string;
    modelId: string;
    wanted: OwnerBillingMode | "not_set" | undefined;
    sameMode: boolean;
    /** How it bills now: the model's setting, else the connection's. */
    effectiveBefore: OwnerBillingMode | "not_set";
    clearModelOverrides: boolean;
    overrides: string[];
    digest: string;
    scope: string;
    inheritingAccounts: string[];
    accountName?: string;
    email?: string;
    viaLabel?: string;
  },
) {
  const provider = providerFromProfileId(facts.profileId) ?? facts.profileId;
  const name = formatSetBillingAccountName(facts.profileId, provider, {
    accountName: facts.accountName,
    email: facts.email,
    viaLabel: facts.viaLabel,
  });
  const reason =
    typeof params.reason === "string" && params.reason.trim()
      ? params.reason.trim()
      : `Setting how ${name} bills, as you asked.`;
  const asking = await (deps.ask ?? askForAccess)({
    requesterId: ctx.agentId,
    change: {
      kind: "account-billing",
      profileId: facts.profileId,
      provider,
      label: name,
      ...(facts.wanted !== undefined && !facts.sameMode ? { mode: facts.wanted } : {}),
      ...(facts.modelId ? { modelId: facts.modelId } : {}),
      ...(facts.clearModelOverrides && facts.overrides.length > 0
        ? { clearModelOverrides: true, overrides: facts.overrides.length }
        : {}),
      before: facts.effectiveBefore,
      digest: facts.digest,
      ...(facts.inheritingAccounts.length > 0 ? { inheritingAccounts: facts.inheritingAccounts } : {}),
    },
    reason,
    sessionKey: ctx.sessionKey,
    operatorDeviceTurn: ctx.operatorDeviceTurn ?? { sessionKey: ctx.sessionKey, agentId: ctx.agentId },
  });
  if (!asking.ok) {
    return err(asking.denial ? "operator_only" : "ask_refused", asking.message);
  }
  return {
    status: "ok",
    profileId: facts.profileId,
    ...(facts.modelId ? { modelId: facts.modelId } : {}),
    asked: true,
    pending: true,
    requestId: asking.requestId,
    question: asking.question,
    ...(asking.alreadyAsked ? { alreadyAsked: true } : {}),
    note: `${asking.message} Flat rate and Free stop ${facts.scope} counting as able to bill, so the operator says yes on the card in this chat, with Allow and Not now; your own confirm does not stand in for it. Nothing changes until they answer, and you are told the answer here.`,
  };
}
