/**
 * An agent asks before it pins itself, or something it starts, to a model the
 * operator keeps out of automatic use (routable model lists plan, phase 3;
 * Frank's decision 3: "an agent asks before pinning itself, or what it starts,
 * to a not-routable model"; on 2026-11-16 he added that a one-off call naming
 * such a model asks first too, which agents/one-call-model.ts does).
 *
 * "Kept out" is the one rule's answer for chat (canon/model-routability.ts,
 * asked through routing/chat-row-routability.ts): the model is blocked, or its
 * account is kept out of chat and the model was not allowed one by one (the
 * routing experience, lane 2). So an agent's pin on a model of a kept-out key
 * asks first, as a pin on a blocked model does.
 *
 * A not-routable model is the one an operator would not have Player One pick by
 * itself, usually because it bills per token. A pin outlasts one call, so an
 * agent's pin to one is the operator's to allow, on the approval card
 * (permission-requests kind `model-pin`). The operator's yes is stored as a
 * grant that ONE pin of that model redeems within `MODEL_PIN_GRANT_TTL_MS`.
 *
 * This is the write-time arm for an agent's pin, raised by the one pin writer
 * (`gateway/sessions-patch.ts`, which every spawn, teammate start,
 * `models(action=switch)` and `session_status` goes through) and by the cron
 * tool for a job's model. An operator's own pin never meets it.
 *
 * The instance switch "Agents can ask to use models outside routing"
 * (canon/agent-model-choice.ts) comes first: while it is off, no agent pins
 * such a model at all, and no card asks. While it is on, a grant lets one pin
 * through: the operator's yes on the card, or the `models` tool's own when
 * words the operator is recorded as writing name the model (agents/agent-model-choice.ts).
 */

import type { AvailabilityReasonCode } from "../canon/availability-verdict.js";
import { splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import type { NotRoutableLevel } from "../canon/model-routability.js";
import type { PlayerOneConfig } from "../config/config.js";
import { agentNamedAccountRefusal } from "./auth-profiles/agent-named-account.js";
import { modelOwnYesWait } from "./auth-profiles/allowed-model-account.js";
import { evaluateAvailability } from "./availability/evaluate.js";
import { knownCanBill } from "./availability/known-can-bill.js";
import { modelKey } from "./model-key.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { buildModelAliasIndex, resolveModelRefFromString } from "./model-selection.js";
import { readChatRowJudge } from "./routing/chat-row-routability.js";
import { hasModelPinGrant, readAgentsMayAskOutsideRouting, redeemModelPinGrant } from "./routing/store.js";
import { outsideRoutingSwitchOffRefusal, ownYesWay } from "./tools/routing-row-words.js";

/** How long the operator's yes to one pin stays good. */
export const MODEL_PIN_GRANT_TTL_MS = 30 * 60 * 1000;

export type AgentNotRoutablePinRefusal = {
  kind: "MODEL_NOT_ROUTABLE";
  /** Provider-qualified model id. */
  candidate: string;
  /** Structured availability reason from `evaluateAvailability`. */
  reason?: AvailabilityReasonCode;
  /** Whether the model's accounts may add to a bill: also true for a plan when nothing says what usage past it costs. */
  canBill?: boolean;
  message: string;
};

/**
 * The one sentence every surface says, naming the way on. `level` is the rule's: the model's switch, or its
 * account's place. With the switch off (`agentsMayAsk` false) there is no way on for an agent: the operator picks it.
 */
export function formatNotRoutablePinRefusal(
  candidate: string,
  level: NotRoutableLevel = "model",
  agentsMayAsk = true,
  /** The operator allowed it, but its account bills and was never allowed for chat (canon `needsOk`). */
  needsOk = false,
  canBill?: boolean,
  /** The model waits for a yes of its own (`modelOwnYesWait`): the account's yes would not lift it. */
  ownYes?: { accountOn: boolean },
): string {
  if (needsOk && ownYes) {
    return (
      `Model "${candidate}" waits for the operator's OK for chat: it can add to their bill and needs a yes of its own, ` +
      `and an agent naming or pinning it is not that yes. ` +
      `${ownYesWay({ key: candidate, kind: "chat", onPage: "press Allow on its row on Routing & Models → Chat & Rules", agentsMayAsk })} ` +
      `Nothing was changed.`
    );
  }
  if (needsOk) {
    return (
      `Model "${candidate}" waits for the operator's OK for chat: they chose to use it automatically, but its account ` +
      `bills and was never allowed for chat, and an agent naming or pinning it is not their yes. Ask them with ` +
      `providers(action=use_for, provider="${candidate.split("/")[0]}", kinds=["chat"]), which puts the account's terms ` +
      `on a card, or have them press Allow on its row on Routing & Models → Chat & Rules. Nothing was changed.`
    );
  }
  if (!agentsMayAsk) {
    return outsideRoutingSwitchOffRefusal(`Model "${candidate}"`, { canBill });
  }
  const why =
    level === "account" && ownYes?.accountOn
      ? "it can add to the operator's bill and has no yes of its own"
      : level === "account"
        ? "its account's Chat switch is off in its Used for panel on Accounts"
        : "the operator switched it off for chat on Routing & Models → Chat & Rules";
  return (
    `Model "${candidate}" is used only when picked (${why}), so an agent may pin ` +
    `it, or start something on it, only with the operator's yes. Ask with models(action=ask_pin, model="${candidate}", ` +
    `reason="<one sentence the operator reads on the card>"); when the operator's recorded words name it (their ` +
    `message in this turn, a scheduled job they wrote, or, in an arc they approved, your pinned brief), no card is ` +
    `needed. Try again once ` +
    `they approve. Nothing was changed. A single call of another kind that names such a model, such as one image, asks the same way (ask_pin with kind), ` +
    `unless its account bills and is not allowed for that kind: that one is refused until they allow the account (use_for).`
  );
}

/**
 * Null when an agent may pin this model: it is routable, or the operator has
 * approved a pin of it. NEVER spends the grant: the pin writer asks this early
 * and spends the grant (`spendAgentNotRoutablePinGrant`) only when the pin is
 * actually written, so a later refusal (the context-fit guard, a failed
 * `cron.add`) does not cost the operator's yes. Fails open on a store that
 * cannot be read, so trouble in the store never refuses every pin. An account
 * named with the model (`profileId`) that is used only when a person picks it
 * is refused whatever yes the model has: that yes names no account.
 */
export function resolveAgentNotRoutablePinRefusal(params: {
  provider: string;
  model: string;
  profileId?: string;
}): AgentNotRoutablePinRefusal | null {
  const candidate = modelKey(params.provider, params.model);
  const accountRefusal = agentNamedAccountRefusal(params.profileId);
  if (accountRefusal) {
    return {
      kind: "MODEL_NOT_ROUTABLE",
      candidate,
      reason: "only_when_picked_account",
      message: `${accountRefusal} Nothing was changed.`,
    };
  }
  try {
    const availVerdict = evaluateAvailability({
      kind: "chat",
      modelRef: { provider: params.provider, model: params.model },
      caller: "agent",
    });
    if (
      !availVerdict.enabled &&
      (availVerdict.reason === "disabled_model_for_kind" ||
        availVerdict.reason === "disabled_provider" ||
        availVerdict.reason === "disabled_capability_for_pool")
    ) {
      return {
        kind: "MODEL_NOT_ROUTABLE",
        candidate,
        reason: availVerdict.reason,
        canBill: availVerdict.canBill,
        message: availVerdict.explanation,
      };
    }
    const verdict = readChatRowJudge()({ provider: params.provider, model: params.model });
    if (verdict.routable) {
      return null;
    }
    // The switch first: off, no grant lets an agent's pin through (one granted before it was turned off included).
    const agentsMayAsk = readAgentsMayAskOutsideRouting();
    if (agentsMayAsk && hasModelPinGrant(candidate)) {
      return null;
    }
    const canBill = knownCanBill("chat", { provider: params.provider, model: params.model });
    return {
      kind: "MODEL_NOT_ROUTABLE",
      candidate,
      reason: availVerdict.reason,
      canBill: canBill ?? availVerdict.canBill,
      message: formatNotRoutablePinRefusal(
        candidate,
        verdict.level,
        agentsMayAsk,
        verdict.level === "account" && verdict.needsOk === true,
        canBill,
        verdict.level === "account" ? modelOwnYesWait(params.provider, "chat", candidate) : undefined,
      ),
    };
  } catch {
    return null;
  }
}

/**
 * Whether the operator keeps a model out of automatic use at all, whatever yes they gave for an agent's pin of it: the
 * check for a model an agent's choice would run by itself, such as a routing profile's later models, which no grant
 * lets through. The judge `resolveAgentNotRoutablePinRefusal` reads; a read that fails answers no, as it does there.
 */
export function isKeptOutOfAutomaticUse(params: { provider: string; model: string }): boolean {
  try {
    return !readChatRowJudge()(params).routable;
  } catch {
    return false;
  }
}

/**
 * Spend the operator's yes for a pin that is now written. A model that is not
 * kept out has none to spend. False when the grant was spent between the check
 * and now (another agent's pin got there first): the caller then refuses.
 */
export function spendAgentNotRoutablePinGrant(params: { provider: string; model: string }): boolean {
  const candidate = modelKey(params.provider, params.model);
  try {
    return (
      readChatRowJudge()({ provider: params.provider, model: params.model }).routable || redeemModelPinGrant(candidate)
    );
  } catch {
    return true;
  }
}

/**
 * A model a tool was handed as written (`provider/model`, an alias or a bare
 * id, a level on it), read the way the router reads a chain entry, then asked
 * like a pin. Null when it names no row, or the row is not kept out or is
 * approved. Does not spend the grant: `spendAgentNotRoutableRefGrant` does,
 * once the tool has done its work.
 */
export function resolveAgentNotRoutableRefRefusal(
  rawModel: unknown,
  cfg?: PlayerOneConfig,
): AgentNotRoutablePinRefusal | null {
  const resolved = resolveRefFromTool(rawModel, cfg);
  return resolved ? resolveAgentNotRoutablePinRefusal(resolved) : null;
}

export function spendAgentNotRoutableRefGrant(rawModel: unknown, cfg?: PlayerOneConfig): void {
  const resolved = resolveRefFromTool(rawModel, cfg);
  if (resolved) {
    spendAgentNotRoutablePinGrant(resolved);
  }
}

/**
 * A model as a tool was handed it, as the router reads a chain entry: its provider and id, with the account it names,
 * or null when it names no model.
 */
export function resolveRefFromTool(
  rawModel: unknown,
  cfg?: PlayerOneConfig,
): { provider: string; model: string; profileId?: string } | null {
  if (typeof rawModel !== "string" || !rawModel.trim()) {
    return null;
  }
  const ref = splitTrailingThinkingLevel(rawModel.trim()).ref;
  try {
    const resolved = resolveModelRefFromString({
      raw: ref,
      ...(cfg ? { cfg, aliasIndex: buildModelAliasIndex({ cfg }) } : {}),
    });
    if (!resolved) {
      return null;
    }
    const rawProfile = splitTrailingAuthProfile(ref).profile;
    const resolvedSplit = splitTrailingAuthProfile(splitTrailingThinkingLevel(resolved.ref.model).ref);
    const profile = rawProfile ?? resolvedSplit.profile;
    return {
      provider: resolved.ref.provider,
      model: resolvedSplit.model,
      ...(profile ? { profileId: profile } : {}),
    };
  } catch {
    return null;
  }
}
