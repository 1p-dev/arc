/**
 * How an agent's choice of a harness's model meets the operator's rules on models kept out of automatic use, as the
 * ordinary pin writer's agent arms do (`gateway/sessions-patch.ts`, `agents/model-pin-approval.ts`): a harness on
 * Arc's account bills like any Arc chat, so it is not exempt. Every way an agent picks one passes it: a change of a
 * chat's model (`write.ts`), a `teammate` start, named or on the agent's default (`team-chat/start-harness.ts`), and a
 * harness agent's default model, at its making and on a change (`agent-harness/creation.ts`, `agent-harness/update.ts`).
 * `refusal` asks before anything is written; `spend` uses the operator's one yes, if one is needed, as the choice is
 * about to be written, so no grant outlives the choice it was given for, and two choices at once cannot share it.
 */

import {
  type AgentNotRoutablePinRefusal,
  formatNotRoutablePinRefusal,
  isKeptOutOfAutomaticUse,
  resolveAgentNotRoutablePinRefusal,
  spendAgentNotRoutablePinGrant,
} from "../model-pin-approval.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";

export type HarnessPinGate = {
  /** `profileId`: the account named with the model, which may be one only a person picks. */
  refusal: (ref: { provider: string; model: string; profileId?: string }) => AgentNotRoutablePinRefusal | null;
  spend: (ref: { provider: string; model: string }) => boolean;
  /**
   * Whether the operator keeps the model out of automatic use at all, whatever yes they gave: for a model an agent's
   * choice runs by itself (a routing profile's later models). A gate without it answers by its refusal.
   */
  keptOut?: (ref: { provider: string; model: string }) => boolean;
};

export const HARNESS_PIN_GATE: HarnessPinGate = {
  refusal: resolveAgentNotRoutablePinRefusal,
  spend: spendAgentNotRoutablePinGrant,
  keptOut: isKeptOutOfAutomaticUse,
};

/** `provider/model[@account]`, read into its parts, so the model is judged by its own name and the account by its. */
function selectionOf(ref: string): { provider: string; model: string; profileId?: string } | undefined {
  const { model: bare, profile } = splitTrailingAuthProfile(ref);
  const slash = bare.indexOf("/");
  return slash > 0
    ? { provider: bare.slice(0, slash), model: bare.slice(slash + 1), ...(profile ? { profileId: profile } : {}) }
    : undefined;
}

/**
 * Whether `ref` (a `provider/model`) is kept out of automatic use, so that no yes lets it run by itself (re-review of
 * lane W, C: a profile's later model on a grant).
 */
export function harnessKeptOut(ref: string, gate: HarnessPinGate = HARNESS_PIN_GATE): boolean {
  const selection = selectionOf(ref);
  if (!selection) {
    return false;
  }
  const model = { provider: selection.provider, model: selection.model };
  return gate.keptOut ? gate.keptOut(model) : gate.refusal(model) !== null;
}

/** Why an agent may not choose `ref` (a `provider/model`), asked before anything is written; undefined when it may. */
export function harnessPinRefusal(
  ref: string,
  gate: HarnessPinGate = HARNESS_PIN_GATE,
): AgentNotRoutablePinRefusal | undefined {
  const selection = selectionOf(ref);
  return (selection && gate.refusal(selection)) || undefined;
}

/**
 * The operator's one yes for `ref`, spent as the choice is written, when one is needed; the refusal when a grant it
 * relied on was spent in between. Ask `harnessPinRefusal` first.
 */
export function spendHarnessPin(
  ref: string,
  gate: HarnessPinGate = HARNESS_PIN_GATE,
): AgentNotRoutablePinRefusal | undefined {
  const selection = selectionOf(ref);
  if (!selection || gate.spend({ provider: selection.provider, model: selection.model })) {
    return undefined;
  }
  const candidate = `${selection.provider}/${selection.model}`;
  return { kind: "MODEL_NOT_ROUTABLE", candidate, message: formatNotRoutablePinRefusal(candidate) };
}

/** Both, for a choice written at once: the refusal, else the spend's refusal, else undefined. */
export function gateHarnessPin(
  ref: string,
  gate: HarnessPinGate = HARNESS_PIN_GATE,
): AgentNotRoutablePinRefusal | undefined {
  return harnessPinRefusal(ref, gate) ?? spendHarnessPin(ref, gate);
}
