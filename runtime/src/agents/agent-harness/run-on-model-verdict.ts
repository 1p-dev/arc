/**
 * What a model meets on the harness picked to run it, beyond whether an account can serve it: the one rule behind the
 * Run on menus' check and the start of a chat (`session-target-decision.ts`).
 *
 * - A Claude model outside Arc and Claude Code: Anthropic serves a Claude sign-in there from the extra usage the
 *   person buys, and has refused OpenCode's turns without it. So it is offered with a warning wherever a Claude sign-in
 *   could pay, and refused only where every account that could pay is a Claude sign-in connected directly whose current
 *   usage reading says its extra usage is off or at its spend limit. Nothing else in the reading refuses.
 * - A model that a harness on its own sign-in (Antigravity CLI) may run but does not list is offered with a warning:
 *   the start checks the account's live list.
 *
 * The usage reading is the one already held; no provider is asked. One that is missing, past its refresh time or kept
 * after a failed refresh never refuses, nor does a sign-in behind a router, which sends the request its own way.
 */

import { CLAUDE_HARNESS, harnessDefinition, type HarnessId } from "../../canon/harnesses/index.js";
import { harnessOwnModelOf } from "../../canon/harnesses/own-models.js";
import { harnessModelIdFor } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { type HarnessListedAccount, usableListedAccounts } from "../../gateway/harness-pool/list.js";
import {
  chainEntryCandidate,
  type HarnessModelCandidate,
  readHarnessSessionCandidates,
} from "../../gateway/harness-pool/session-profile.js";
import { readPoolStanding } from "../../gateway/harness-pool/standing.js";
import { peekProviderUsageSnapshots } from "../../infra/provider-usage.load.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { accountKindForCredential } from "../account-plan-predicate.js";
import { accountUseRefusal } from "../auth-profiles/account-use-refusal.js";
import { payerAffinityGroupKey } from "../auth-profiles/payer-affinity.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";

const log = createSubsystemLogger("agent-harness");

export const CLAUDE_SIGN_IN_WARNING = "On a Claude sign-in, Anthropic may charge extra usage or refuse.";
export const CLAUDE_SIGN_IN_REFUSAL =
  "Anthropic refuses this on a Claude sign-in without extra usage. Turn on extra usage, or add an Anthropic API key.";
/** The same refusal when the list holds an API key that would pay once it is on for chat. */
export const CLAUDE_SIGN_IN_REFUSAL_KEY_OFF =
  "Anthropic refuses this on a Claude sign-in without extra usage. Turn on extra usage, or turn Chat on for this chat's Anthropic API key on Admin, Accounts & Pools.";
export const CLAUDE_SIGN_IN_REFUSAL_CODE = "claude_sign_in_no_extra_usage";
export const OWN_MODEL_WARNING = "Antigravity runs only the models its sign-in offers, and may not have this one.";

/** The harnesses Anthropic refuses on a Claude sign-in that has no extra usage to serve them. */
const REFUSED_WITHOUT_EXTRA_USAGE: ReadonlySet<HarnessId> = new Set<HarnessId>(["opencode"]);

export type RunOnModelVerdict = { ok: true; warning?: string } | { ok: false; code: string; error: string };

/** The warning for a model a harness on its own sign-in does not list, matched by the id its start asks for. */
export function ownModelWarning(harness: HarnessId, model: string | undefined): string | undefined {
  const definition = harnessDefinition(harness);
  return model && definition.models.own && !harnessOwnModelOf(definition, harnessModelIdFor(harness, model))
    ? OWN_MODEL_WARNING
    : undefined;
}

/**
 * The models a session on `harness` may run, when a Claude model is among them; none otherwise, or when they cannot be
 * read. `named` is the model it is given; without one it runs its routing profile's.
 */
export function claudeModelsToRun(params: {
  harness: HarnessId;
  cfg: PlayerOneConfig;
  named?: string;
  profile?: string | null;
}): readonly HarnessModelCandidate[] {
  const { harness, cfg, named, profile } = params;
  if (harness === CLAUDE_HARNESS.id) {
    return [];
  }
  try {
    // A named `provider/model` is all the session runs: no profile is read for it.
    const given = named ? chainEntryCandidate(named) : undefined;
    const read = given
      ? { pinned: given, models: [given] }
      : readHarnessSessionCandidates({ harness, cfg, profile, ...(named ? { pinned: named } : {}) });
    const known = !named || read.pinned !== undefined;
    return known && read.models.some((model) => model.provider === CLAUDE_HARNESS.provider) ? read.models : [];
  } catch {
    return [];
  }
}

/** The accounts that could pay for `model`: of `list`, or of every account when no pool is settled. */
function payersOf(
  model: HarnessModelCandidate,
  params: { list?: readonly HarnessListedAccount[]; store: AuthProfileStore; cfg: PlayerOneConfig; now: number },
): string[] {
  const { list, store, cfg, now } = params;
  const provider = normalizeProviderIdForAuth(model.provider);
  const pin = model.profileId;
  // An account used only when picked pays where the session's own model names it.
  const listed = list
    ? usableListedAccounts(list, provider, store, pin ? [pin] : [])
    : Object.entries(store.profiles)
        .filter(([id, cred]) => normalizeProviderIdForAuth(cred.provider) === provider && !accountUseRefusal(store, id))
        .map(([id]) => id);
  // An account pinned on a router may hand over to the others of its connection, so they could pay too.
  const group = pin ? payerAffinityGroupKey(pin, store) : undefined;
  const allowed = pin
    ? listed.filter((id) => id === pin || (group !== undefined && payerAffinityGroupKey(id, store) === group))
    : listed;
  return readPoolStanding({ store, provider, cfg, now, listed: allowed }).accounts.map((account) => account.profileId);
}

type Payers = { store: AuthProfileStore; list?: readonly HarnessListedAccount[] };

/** The verdict on what a session may run. `accounts` is read only for a Claude model; failing, it never refuses. */
export function claudeRunOnVerdict(
  params: Parameters<typeof claudeModelsToRun>[0] & { now: number; accounts: () => Payers },
): RunOnModelVerdict {
  const models = claudeModelsToRun(params);
  if (models.length === 0) {
    return { ok: true };
  }
  try {
    return claudeSignInVerdict({ ...params, ...params.accounts(), models });
  } catch (error) {
    log.warn(`evt=run-on-accounts-unread harness=${params.harness} error=${error instanceof Error ? error.name : "-"}`);
    return { ok: true, warning: CLAUDE_SIGN_IN_WARNING };
  }
}

/** Refused only when no model in `models` has an account that might serve it. */
function claudeSignInVerdict(
  params: Payers & { harness: HarnessId; models: readonly HarnessModelCandidate[]; cfg: PlayerOneConfig; now: number },
): RunOnModelVerdict {
  const { harness, models, store, now } = params;
  const isSignIn = (id: string) =>
    accountKindForCredential(CLAUDE_HARNESS.provider, store.profiles[id]) === "subscription";
  const cannotServe = (id: string) => {
    if (isVirtualAccountCredential(store.profiles[id])) {
      return false;
    }
    const reading = peekProviderUsageSnapshots(now).find((snapshot) => snapshot.profileId === id);
    const extra = reading?.stale === false && !reading.error && !reading.refreshIssue ? reading.extraUsage : undefined;
    return extra?.enabled === false || extra?.spendLimitReached === true;
  };
  let signInCouldPay = false;
  let mayServe = false;
  for (const model of models) {
    const payers = payersOf(model, params);
    const signIns = model.provider === CLAUDE_HARNESS.provider ? payers.filter(isSignIn) : [];
    signInCouldPay ||= signIns.length > 0;
    mayServe ||= payers.length > signIns.length || signIns.some((id) => !cannotServe(id));
  }
  if (!signInCouldPay) {
    return { ok: true };
  }
  if (mayServe || !REFUSED_WITHOUT_EXTRA_USAGE.has(harness)) {
    return { ok: true, warning: CLAUDE_SIGN_IN_WARNING };
  }
  // Who would pay with Chat on. A key that waits for its own list's yes is not helped by it, and is left as it is.
  const withChatOn = params.list?.map((account) =>
    account.needsOk && (account.yesIsChatPlace || account.yesElsewhere) && !accountUseRefusal(store, account.profileId)
      ? { ...account, needsOk: undefined }
      : account,
  );
  const keyIsOff =
    withChatOn !== undefined &&
    models.some(
      (model) =>
        model.provider === CLAUDE_HARNESS.provider &&
        payersOf(model, { ...params, list: withChatOn }).some((id) => !isSignIn(id)),
    );
  return {
    ok: false,
    code: CLAUDE_SIGN_IN_REFUSAL_CODE,
    error: keyIsOff ? CLAUDE_SIGN_IN_REFUSAL_KEY_OFF : CLAUDE_SIGN_IN_REFUSAL,
  };
}
