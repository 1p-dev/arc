/**
 * The one gate for a model, or a provider, an agent names for ONE call: an
 * image, a decision, a description of an image or a PDF, a spoken line (Frank,
 * 2026-11-16: "a one-off call naming a model outside the routing asks first",
 * and the ask suggests adding it to the routing, so it is easy next time).
 *
 * The row is read in the kind's own order, the answer its page draws
 * (agents/routing/kind-resolver.ts):
 *   - used automatically for the kind (or not one of its rows): the call goes;
 *   - turned off for the kind: refused, as every surface refuses it;
 *   - kept out by an account that can bill and is not allowed for the kind,
 *     whether or not the operator allowed the model (held for their OK, or
 *     never allowed): refused with the way to the account's yes,
 *     `providers(action=use_for)` or the row on the kind's page; ask_pin does
 *     not lift it (the coordinator's ruling under Frank's, 2026-11-16; one
 *     lookup and one refusal, `namedRowOf` and `needsOkRefusal`);
 *   - any other row used only when picked (its account kept out but unable to
 *     bill, the model blocked, a row offered only on purpose): the same gate as an agent's pin
 *     (agents/agent-model-choice.ts), except that for non-chat one-off calls
 *     (which have no chat model picker; Frank, 2026-12-05,
 *     D-1205-non-chat-explicit-pick) the operator's recorded words naming the
 *     model or provider are honoured even while "Agents can ask to use models
 *     outside routing" is off. Turned-off models/accounts (`off`) and paying
 *     accounts awaiting `providers(action=use_for)` (`bills`) remain strictly
 *     refused before reaching this branch. Without recorded operator words:
 *     refused when the switch is off; when on, goes ahead if their yes on a
 *     card waits for it (spent by this call), otherwise refused with
 *     `models(action=ask_pin, model, kind, reason)`.
 * Every refusal for a row used only when picked ends with how to make it easy
 * next time: add it to the kind's list.
 *
 * An operator's own picks never come here: the page's Test, their pins, an
 * agent's stored voice and Fast voice.
 */

import { splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import { ROUTING_KIND_LABELS } from "../canon/routing-kinds.js";
import { curatedDispatchModelId } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { AgentModelChoiceCaller } from "./agent-model-choice.js";
import { modelOwnYesWait } from "./auth-profiles/allowed-model-account.js";
import { knownCanBill } from "./availability/known-can-bill.js";
import { buildModelAliasIndex, resolveModelRefFromString } from "./model-selection.js";
import { oneCallGrantHolders, oneCallGrantKey } from "./one-call-grant.js";
import {
  type KindAccountLevel,
  type KindOrder,
  type KindRowState,
  LISTED_KIND_PAGES,
  type ListedKind,
  namedRowOf,
  needsOkRefusal,
  turnedOffRefusal,
} from "./routing/kind-resolver.js";
import { kindAccountFacts } from "./routing/kind-sources.js";
import { isRoutingStoreReadable, readAgentsMayAskOutsideRouting, redeemModelPinGrant } from "./routing/store.js";
import { sessionSandboxedOrUnknown } from "./sandbox/runtime-status.js";
import { outsideRoutingSwitchOffRefusal, outsideRoutingWarning, ownYesWay } from "./tools/routing-row-words.js";
import { sandboxedAccountRef } from "./tools/sandboxed-profile-ids.js";
import { type TurnContextInput, isSandboxedReader } from "./turn-use-scope.js";

/** The gate's answer: the call goes (with the billing warning when it is outside routing), or it is refused. */
export type OneCallAnswer = { go: true; warning?: string } | { go: false; message: string };

/** The kind's use in the words a sentence carries: "making images". */
function useWords(kind: ListedKind): string {
  const label = ROUTING_KIND_LABELS[kind];
  return label.charAt(0).toLowerCase() + label.slice(1);
}

/**
 * The refusal for a row whose account bills and is not allowed for the kind: the way is the account's yes, or the
 * model's own where it waits for one.
 */
export function oneCallBillingRefusal(kind: ListedKind, state: KindRowState, opts?: { sandboxed?: boolean }): string {
  if (modelOwnYesWait(state.row.provider, kind, state.row.key)) {
    const page = LISTED_KIND_PAGES[kind];
    return (
      `${state.row.key} waits for the operator's OK for ${useWords(kind)}: it can add to their bill and needs a yes of ` +
      `its own, and an agent naming it is not that yes. Nothing was called. ` +
      ownYesWay({
        key: state.row.key,
        kind,
        onPage:
          state.needsOk === true
            ? `press Allow on its row on ${page}`
            : `move its row up on ${page}, which asks them once`,
        agentsMayAsk: readAgentsMayAskOutsideRouting(),
      })
    );
  }
  const account = state.needsOkAccount ?? state.billingAccount;
  const shownAccount = opts?.sandboxed && account ? sandboxedAccountRef(account) : account;
  return needsOkRefusal(kind, state.row.key, shownAccount, {
    held: state.needsOk === true,
    provider: state.row.provider,
  });
}

/** How to make it easy next time, in one sentence: the row joins the kind's list. */
export function oneCallNextTime(kind: ListedKind, key: string): string {
  return (
    `To have ${key} used for ${useWords(kind)} without asking next time, the operator can add it to the list on ` +
    `${LISTED_KIND_PAGES[kind]} (models(action=allow, model="${key}", kind="${kind}") asks them on a card).`
  );
}

/**
 * The refusal while the operator has not answered: what to ask with, and the way to the list. `canBill` is
 * `knownCanBill`'s answer: only a known no leaves the bill out.
 */
export function oneCallAskRefusal(kind: ListedKind, key: string, canBill?: boolean): string {
  const bill = canBill === false ? "" : " and may bill per use";
  return (
    `${key} is used only when picked for ${useWords(kind)}${bill}, so naming it for one call needs the ` +
    `operator's yes. Ask with models(action=ask_pin, model="${key}", kind="${kind}", reason="<one sentence the ` +
    `operator reads on the card>"); their yes covers one call within 30 minutes, and you are told the answer. ` +
    `Nothing was called. ${oneCallNextTime(kind, key)}`
  );
}

/**
 * An agent's call naming `named` for `kind`: go, or refused with the way on. Spends the operator's waiting yes
 * when this call is what it was for. Fails open when the routing store cannot be read, as the pin gate does.
 */
/** The kinds whose rows are providers, not models: a name there is the provider's id, never read as a model. */
const PROVIDER_KINDS: ReadonlySet<ListedKind> = new Set(["web-search", "spoken-replies", "live-voice"]);

/** Whether a kind's rows are providers, so a name there is a provider's id. */
export function oneCallRowsAreProviders(kind: ListedKind): boolean {
  return PROVIDER_KINDS.has(kind);
}

/**
 * The name as dispatch reads it, for a model kind: the auth profile (`@profile`) and a level (`[high]`) off, a
 * config alias or a bare id resolved, the provider normalised, and a superseded id as the successor dispatch sends.
 * The gate judges what will run, never only the string an agent typed. A name that resolves to nothing stays as typed.
 */
export function oneCallDispatchName(kind: ListedKind, named: string, cfg: PlayerOneConfig | undefined): string {
  if (PROVIDER_KINDS.has(kind)) {
    return named.trim();
  }
  const raw = splitTrailingThinkingLevel(named.trim()).ref;
  const resolved = resolveModelRefFromString({
    raw,
    ...(cfg ? { cfg, aliasIndex: buildModelAliasIndex({ cfg }) } : {}),
  });
  if (!resolved) {
    return raw;
  }
  const { provider, model } = resolved.ref;
  return `${provider}/${curatedDispatchModelId(provider, model)}`;
}

/** The refusal while the routing store or the accounts cannot be read: nothing tells a row used only when picked apart. */
export function oneCallUncheckedRefusal(kind: ListedKind, named: string): string {
  return (
    `${named.trim()} cannot be checked for ${useWords(kind)} now: the routing lists or the accounts cannot be read, so ` +
    "a model named for one call is refused rather than run unchecked. Nothing was called. Try again shortly, and tell " +
    "the operator if it goes on."
  );
}

/**
 * An agent's call naming `named` for `kind`: go, or refused with the way on. Spends the operator's waiting yes for
 * this chat when this call is what it was for. The yes is spent here, when the call passes the gate: the call's own
 * checks and its provider come after, so a call that then fails (an unreadable file, a provider error) has used it,
 * and the agent asks again. While the routing store or the accounts cannot be read, the kind's lists read as the
 * default order and every account as placed, so a named model is refused (the store's readers answer the default on
 * failure: the operator's switch, for one, reads off).
 */
export async function decideOneCallModel(params: {
  kind: ListedKind;
  named: string;
  order: KindOrder;
  caller: AgentModelChoiceCaller;
  /** Other names the row goes by, which the operator's words may use: the model's name. */
  names?: readonly string[];
  /** The turn the call is for, when the caller is not in its scope (a reply spoken after its run). */
  turnContext?: TurnContextInput;
  /** The kind's account level, as its order read it; absent, the main agent's accounts for the kind, in the turn's pool. */
  account?: KindAccountLevel & { storeReadable?: () => boolean };
  /** The calling session is sandboxed: a refusal names the account by its stand-in. */
  sandboxed?: boolean;
}): Promise<OneCallAnswer> {
  const { kind } = params;
  const account = params.account ?? kindAccountFacts({ kind, turnContext: params.turnContext });
  if (!isRoutingStoreReadable() || account.storeReadable?.() === false) {
    return { go: false, message: oneCallUncheckedRefusal(kind, params.named) };
  }
  const found = namedRowOf(params.order, oneCallDispatchName(kind, params.named, params.caller.cfg), {
    account,
    rowsAreProviders: PROVIDER_KINDS.has(kind),
  });
  if (!("row" in found)) {
    return { go: true };
  }
  const key = found.row.row.key;
  if (found.state === "off") {
    return { go: false, message: turnedOffRefusal(kind, key) };
  }
  if (found.state === "bills") {
    const sandboxed =
      params.sandboxed === true ||
      isSandboxedReader() ||
      (params.caller.sessionKey
        ? sessionSandboxedOrUnknown({ cfg: params.caller.cfg, sessionKey: params.caller.sessionKey })
        : false);
    return { go: false, message: oneCallBillingRefusal(kind, found.row, { sandboxed }) };
  }
  const slash = key.indexOf("/");
  const provider = slash > 0 ? key.slice(0, slash) : found.row.row.provider;
  const model = slash > 0 ? key.slice(slash + 1) : undefined;
  // Only this branch reads the operator's words, so only it loads that gate (agent-model-choice.runtime.ts).
  // Non-chat one-off calls have no chat model picker, so an explicit operator pick (`told`) is honoured even while
  // "Agents can ask to use models outside routing" is off (D-1205-non-chat-explicit-pick); `off` and `bills` rows
  // were already refused above.
  const { resolveAgentModelChoice } = await import("./agent-model-choice.runtime.js");
  const choice = await resolveAgentModelChoice({
    provider,
    ...(model ? { model } : {}),
    names: params.names ?? [],
    routable: false,
    caller: params.caller,
    honourExplicitPickWhenSwitchOff: true,
  });
  const canBill = knownCanBill(kind, { provider, model: model ?? "" });
  const warning = outsideRoutingWarning({
    subject: key,
    agentsMayAsk: choice.agentsMayAsk,
    ...(choice.toldBy ? { toldBy: choice.toldBy } : {}),
    canBill,
  });
  if (choice.outcome === "told") {
    return { go: true, warning };
  }
  if (choice.outcome === "refused") {
    return {
      go: false,
      message: `${outsideRoutingSwitchOffRefusal(`${key} for ${useWords(kind)}`, { canBill, page: LISTED_KIND_PAGES[kind] })} ${oneCallNextTime(kind, key)}`,
    };
  }
  // The operator's yes on the one-call card, raised from this chat (or by this agent), if it waits: this call spends it.
  const sessionKey = params.caller.sessionKey;
  const holders = oneCallGrantHolders(sessionKey, sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : undefined);
  if (holders.some((holder) => redeemModelPinGrant(oneCallGrantKey(kind, key, holder)))) {
    return { go: true, warning };
  }
  return { go: false, message: oneCallAskRefusal(kind, key, canBill) };
}
