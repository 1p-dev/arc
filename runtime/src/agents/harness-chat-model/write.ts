/**
 * The one write of a coding-harness chat's model, for `sessions.patch` (`gateway/sessions-patch-harness-model.ts`) and
 * a typed `/model` (`auto-reply/reply/directive-handling.harness-model.ts`): the session's model where the ACP control
 * plane reads it (`acp.runtimeOptions.model`, as `/acp model` writes it), which its next turn sends to the harness, and
 * the chat's pin beside it (`providerOverride`/`modelOverride`), which the picker and the chat's read-backs show.
 */

import type { ModelInitiatedBy, SessionEntry } from "../../config/sessions/types.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
import {
  type AgentNotRoutablePinRefusal,
  formatNotRoutablePinRefusal,
  resolveAgentNotRoutablePinRefusal,
  spendAgentNotRoutablePinGrant,
} from "../model-pin-approval.js";
import { type HarnessChatModels, harnessChatModelRef, harnessChatModelRefusal } from "./chat-models.js";

/** The session's own model, where the ACP control plane reads it; none puts it back on its harness's route. */
function setSessionModel(entry: SessionEntry, ref: string | undefined): void {
  const acp = entry.acp;
  if (!acp) {
    return;
  }
  const { runtimeOptions: options, ...meta } = acp;
  const { model: _previous, ...rest } = options ?? {};
  const runtimeOptions = ref ? { ...rest, model: ref } : rest;
  entry.acp = Object.keys(runtimeOptions).length > 0 ? { ...meta, runtimeOptions } : meta;
}

/**
 * How an agent's change meets the operator's rules on models kept out of automatic use, as the ordinary pin writer's
 * agent arms do (`gateway/sessions-patch.ts`, `agents/model-pin-approval.ts`): a harness on Arc's account bills like
 * any Arc chat, so it is not exempt. `refusal` asks before the write; `spend` uses the operator's one yes, if one is
 * needed, as the pin is written, so no grant outlives the pin it was given for.
 */
export type HarnessPinGate = {
  refusal: (ref: { provider: string; model: string }) => AgentNotRoutablePinRefusal | null;
  spend: (ref: { provider: string; model: string }) => boolean;
};

const PIN_GATE: HarnessPinGate = {
  refusal: resolveAgentNotRoutablePinRefusal,
  spend: spendAgentNotRoutablePinGrant,
};

export type HarnessChatModelWrite =
  | { kind: "applied"; ref?: string }
  | { kind: "refused"; message: string }
  /** An agent's change of a model the operator keeps out of automatic use, with no yes of theirs to spend. */
  | { kind: "pin-refused"; refusal: AgentNotRoutablePinRefusal };

/**
 * The change written on `next` (a harness chat's row) when `models` allows it, or why not. `model: null` puts the
 * session back on the agent's default model, which the operator set. An agent's change (`initiatedBy: "agent"`) also
 * meets the gate, before anything is written; a refused change writes nothing.
 */
export function writeHarnessChatModel(params: {
  next: SessionEntry;
  models: HarnessChatModels;
  model: string | null;
  initiatedBy?: ModelInitiatedBy;
  gate?: HarnessPinGate;
}): HarnessChatModelWrite {
  const { next, models } = params;
  const actor = params.initiatedBy ? { initiatedBy: params.initiatedBy } : {};
  if (params.model === null) {
    applyModelOverrideToSessionEntry({ entry: next, selection: { isDefault: true }, ...actor });
    setSessionModel(next, models.agentDefault);
    return { kind: "applied" };
  }
  const ref = harnessChatModelRef(models, params.model);
  const refusal = harnessChatModelRefusal(models, ref);
  if (refusal) {
    return { kind: "refused", message: refusal };
  }
  const slash = ref.indexOf("/");
  const selection = { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
  if (params.initiatedBy === "agent") {
    const gate = params.gate ?? PIN_GATE;
    const pinRefusal = gate.refusal(selection);
    if (pinRefusal) {
      return { kind: "pin-refused", refusal: pinRefusal };
    }
    // Spent only now the pin is going to be written; a grant another pin spent in between refuses this one.
    if (!gate.spend(selection)) {
      return {
        kind: "pin-refused",
        refusal: { kind: "MODEL_NOT_ROUTABLE", candidate: ref, message: formatNotRoutablePinRefusal(ref) },
      };
    }
  }
  applyModelOverrideToSessionEntry({ entry: next, selection, ...actor });
  setSessionModel(next, ref);
  return { kind: "applied", ref };
}
