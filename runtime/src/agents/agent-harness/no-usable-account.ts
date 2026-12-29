/**
 * What a harness start says when no account can serve its model: which pool or list was read, why nothing in it serves,
 * and the change that lets the start through. It names no account. A sandboxed or outside caller is told what was read and
 * to ask the operator, never how an account stands or which setting to change.
 *
 * Each way `harnessListServes` leaves an account out has its own step here. An account that no step helps (a key that
 * bills, on its harness's own maker's models) is never offered as the way through.
 */

import { AGENT_USE_SWITCH_LABEL } from "../../canon/agent-use.js";
import { hasTerminalOAuthRefreshEvidence, isOperatorDisableActive } from "../../canon/availability.js";
import { harnessDisplayName } from "../../canon/harnesses/index.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { listedAccountsFromPool } from "../../gateway/harness-pool/effective-pool.js";
import {
  type HarnessFamilyReader,
  type HarnessListedAccount,
  type HarnessPoolRecord,
  usableListedAccounts,
} from "../../gateway/harness-pool/list.js";
import { noPoolSetFix, startAccountSourceWords } from "../../gateway/harness-pool/no-account-text.js";
import { KEPT_FOR_PICK_START } from "../../gateway/harness-pool/only-when-picked-text.js";
import { harnessListServes, keepsFamilyOffBill } from "../../gateway/harness-pool/plan-account.js";
import { accountUseRefusal } from "../auth-profiles/account-use-refusal.js";
import { agentsMayUseAccount } from "../auth-profiles/agent-use.js";
import {
  credentialExtensionState,
  keyNeverUsedReason,
  retiredProviderNotice,
} from "../auth-profiles/extension-ready.js";
import { resolveAuthProfileEligibility } from "../auth-profiles/order.js";
import { isPlaceStepOpen, planQuestionOpen, storedProfileCanBill } from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isProfileInCooldown } from "../auth-profiles/usage.js";
import { isProfileDisabledUpstream, isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import type { AccountPool } from "../routing/pools-store.js";

type StartAccounts =
  /** `missing`: the pool has no row. `record` is the harness's own, with its yeses, only where the start counts them. */
  | { pool: AccountPool; missing?: true; record?: HarnessPoolRecord }
  /** No pool is set: the accounts read in its place, before any was left out for an agent's or an entry's sake. */
  | { listOf: string; accounts: readonly HarnessListedAccount[] };

export type NoUsableAccountParams = {
  harness: string;
  /** The model as the refusal names it (its ref, or its name for a person), and its provider. */
  model: string;
  provider: string;
  from: StartAccounts;
  /** The one account the model is named with, and whether a person named it. */
  account?: string;
  named?: readonly string[];
  store: AuthProfileStore;
  cfg: PlayerOneConfig;
  now: number;
  familyHarnessesOf: HarnessFamilyReader;
  forAgent?: boolean;
  /** A sandboxed or outside caller, as the start decided it. */
  redactSignInLocations?: boolean;
};

/** Why an account is left out, and what lets it serve. `alone`: the whole sentence, where it is the only step. */
type Step = { why: string; fix: string; alone?: string };

const CHAT_ON = "switch Chat on for it in its Used for panel";
const KEPT_FOR_PICK: Step = { why: "is used only when picked", fix: CHAT_ON };

/** An account that can't bill waits for Chat too, corrected to be on a plan with Chat left off. */
const OFF_FOR_CHAT: Step = {
  why: "is off for Chat",
  fix: CHAT_ON,
  alone:
    "An account that could serve it is off for Chat. To use it, switch Chat on in its Used for panel (Admin → Accounts & Pools). Arc's own chats can then use it by themselves too.",
};

/** Its window asks whether it is on a plan. It has no Allow until then, and how it bills isn't known. */
const PLAN_QUESTION: Step = {
  why: "waits for your answer about its plan",
  fix: "answer in its window, with Chat switched on, by choosing “Use automatically”",
  alone:
    "An account that could serve it waits for your answer about its plan, in its window. To use it, answer there with Chat switched on and choose “Use automatically” (Admin → Accounts & Pools).",
};

/** The account's last step of adding is open. Allow opens it; switching Chat on in the Used for panel closes it too. */
const LAST_STEP: Step = {
  why: "can bill and waits for your OK",
  fix: 'click Allow on it, switch Chat on there and choose "Use automatically"',
};

const inOneSentence = (parts: readonly string[]): string => new Intl.ListFormat("en-US").format(parts);

/** The steps that let `entry` serve; undefined when none would. */
function stepsFor(entry: HarnessListedAccount, params: NoUsableAccountParams): Step[] | undefined {
  const { harness, provider, store, cfg, now } = params;
  const id = entry.profileId;
  const cred = store.profiles[id];
  // A sign-in held on a computer runs only its own harness there: no step makes it serve another.
  if (cred?.type === "machine") {
    return undefined;
  }
  if (isVirtualAccountCredential(cred) && cred.display?.status === "not_serving") {
    return undefined;
  }
  if (cred?.type === "api_key" && !isVirtualAccountCredential(cred) && keyNeverUsedReason(cred.provider)) {
    return undefined;
  }
  if (entry.canBill && keepsFamilyOffBill(harness, provider, params.familyHarnessesOf)) {
    return undefined;
  }
  const steps: Step[] = [];
  if (accountUseRefusal(store, id)) {
    steps.push({ why: "is not used in Arc", fix: "turn on Use in Arc for it" });
  }
  if (isOperatorDisableActive(store.operatorDisabled?.[id], now)) {
    steps.push({ why: "is turned off", fix: "turn it back on" });
  }
  if (isProfileDisabledUpstream(store, id)) {
    steps.push({ why: "is paused in its router", fix: "turn it on in the router" });
  }
  const { eligible, reasonCode } = resolveAuthProfileEligibility({ cfg, store, provider, profileId: id, now });
  if (reasonCode === "provider_mismatch" || reasonCode === "mode_mismatch") {
    return undefined;
  }
  if (reasonCode === "extension_not_installed") {
    const retired = !isVirtualAccountCredential(cred) && retiredProviderNotice(entry.provider) !== undefined;
    if (retired || credentialExtensionState(cred) !== "not_installed") {
      return undefined;
    }
    steps.push({ why: "needs an extension that is not installed", fix: "install its extension" });
  } else if (
    !eligible ||
    (isProfileInCooldown(store, id, now) &&
      hasTerminalOAuthRefreshEvidence(store.usageStats?.[id]?.oauthRefreshFailure))
  ) {
    steps.push({ why: "is signed out", fix: "connect it again" });
  }
  if (usableListedAccounts([entry], provider, store, [id]).length === 0) {
    // It waits for a yes in the list it is stored in, which Chat doesn't give.
    if (entry.needsOk && !entry.yesIsChatPlace && !entry.yesElsewhere) {
      return undefined;
    }
    if (planQuestionOpen(store, id)) {
      steps.push(PLAN_QUESTION);
    } else if (isPlaceStepOpen(store, id)) {
      steps.push(LAST_STEP);
    } else {
      // Asked for the model's provider too: a plan's key can bill for its vendor's per-use models.
      const canBill = entry.canBill || storedProfileCanBill(store, id, undefined, provider);
      steps.push(canBill ? { why: "can bill and is not on for chat", fix: CHAT_ON } : OFF_FOR_CHAT);
    }
  } else if (entry.onlyWhenPicked && !params.named?.includes(id)) {
    steps.push(KEPT_FOR_PICK);
  }
  if (params.forAgent && !agentsMayUseAccount(store, id)) {
    steps.push({ why: "is not for agents", fix: `switch on "${AGENT_USE_SWITCH_LABEL}" for it` });
  }
  // Left out for a reason with no step here: never offered.
  return steps.length > 0 ? steps : undefined;
}

const onlyKeptForPick = (steps: readonly Step[]): boolean => steps.length === 1 && steps[0] === KEPT_FOR_PICK;

function stepsSentence(steps: readonly Step[]): string {
  if (onlyKeptForPick(steps)) {
    return KEPT_FOR_PICK_START;
  }
  const [only] = steps;
  if (steps.length === 1 && only?.alone) {
    return only.alone;
  }
  const fix = inOneSentence(steps.map((step) => step.fix));
  return `One that could ${inOneSentence(steps.map((step) => step.why))}. To use it, ${fix} (Admin, Accounts & Pools).`;
}

/** What to do when no account read is one a step would help. */
function otherAccountFix(params: NoUsableAccountParams, onlyBilling: boolean): string {
  const { harness, provider, from } = params;
  const keyUnused = keyNeverUsedReason(provider);
  if (keyUnused) {
    return `${keyUnused}. Choose another model.`;
  }
  const label = providerConsumerLabel(provider);
  const bills = onlyBilling
    ? `${harnessDisplayName(harness)} runs ${label} models only on a sign-in or a plan, never on a key that bills. `
    : "";
  if ("listOf" in from) {
    return `${bills}${noPoolSetFix({ ownHarness: from.listOf, harness, forAgent: params.forAgent })}`;
  }
  return `${bills}Add ${onlyBilling ? "a sign-in" : `an account for ${label} models`} to the pool (Admin, Accounts & Pools), or choose another pool or model.`;
}

/** Why, and what to change. */
function whyAndFix(params: NoUsableAccountParams): string {
  const { harness, provider, from, store, cfg, now, familyHarnessesOf, named, forAgent } = params;
  if ("pool" in from && from.missing) {
    return "The pool can't be found: choose another pool or model.";
  }
  const pool = "pool" in from ? from.pool : undefined;
  const chatOff = pool?.disabledKinds?.chat === true;
  const accounts =
    "pool" in from
      ? listedAccountsFromPool({
          pool: { ...from.pool, disabledKinds: undefined },
          harness,
          store,
          cfg,
          ...(from.record ? { record: from.record } : {}),
          familyHarnessesOf,
          keepOffInArc: true,
        })
      : from.accounts;
  const key = normalizeProviderIdForAuth(provider);
  const ofProvider = accounts.filter(
    (entry) =>
      normalizeProviderIdForAuth(entry.provider) === key && (!params.account || entry.profileId === params.account),
  );
  const chatOn = chatOff
    ? "Chat is switched off for this pool: switch it on in the pool's Advanced section (Admin, Accounts & Pools), or choose another pool."
    : "";
  const list = forAgent ? ofProvider.filter((entry) => agentsMayUseAccount(store, entry.profileId)) : ofProvider;
  if (
    chatOff &&
    harnessListServes({ harness, provider, list, store, cfg, now, familyHarnessesOf, ...(named ? { named } : {}) }) !==
      "none"
  ) {
    return chatOn;
  }
  if (params.account && ofProvider.length === 0) {
    const where = pool ? "in this pool" : "there";
    return `${chatOn} The account named with the model is not ${where} for this model: take it out, or name one that is.`.trim();
  }
  // The fewest changes; of those with one, an account that only waits to be on for chat.
  const [easiest] = ofProvider
    .map((entry) => stepsFor(entry, params))
    .filter((steps) => steps !== undefined)
    .toSorted((a, b) => a.length - b.length || Number(onlyKeptForPick(b)) - Number(onlyKeptForPick(a)));
  const onlyBilling =
    ofProvider.length > 0 &&
    ofProvider.every((entry) => entry.canBill) &&
    keepsFamilyOffBill(harness, provider, familyHarnessesOf);
  return `${chatOn} ${easiest ? stepsSentence(easiest) : otherAccountFix(params, onlyBilling)}`.trim();
}

/** The whole refusal of a start for want of an account. */
export function noUsableAccountError(params: NoUsableAccountParams): string {
  const { harness, model, from } = params;
  const source = startAccountSourceWords("pool" in from ? { pool: from.pool.name } : { listOf: from.listOf }, harness);
  return `No usable account in ${source} can serve ${model} on ${harnessDisplayName(harness)}. ${params.redactSignInLocations ? "Ask the operator." : whyAndFix(params)} Nothing was started.`;
}
