/**
 * An agent asks before it pins itself, or something it starts, to a model the
 * operator keeps out of automatic use (routable model lists plan, phase 3;
 * Frank's decision 3: "an agent asks before pinning itself, or what it starts,
 * to a not-routable model; a one-off call naming a model is allowed").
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
 */

import { canonicalModelKey, modelKey } from "./model-key.js";
import { splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import { readNotRoutableModelKeys, redeemModelPinGrant } from "./routing/store.js";

/** How long the operator's yes to one pin stays good. */
export const MODEL_PIN_GRANT_TTL_MS = 30 * 60 * 1000;

export type AgentNotRoutablePinRefusal = {
  kind: "MODEL_NOT_ROUTABLE";
  /** Provider-qualified model id. */
  candidate: string;
  message: string;
};

/** The one sentence every surface says, naming the way on. */
export function formatNotRoutablePinRefusal(candidate: string): string {
  return (
    `Model "${candidate}" is kept out of automatic use (it is in the Not routable list on Agent Models), so an agent may pin ` +
    `it, or start something on it, only with the operator's yes. Ask with models(action=ask_pin, model="${candidate}", ` +
    `reason="<one sentence the operator reads on the card>"), and try again once they approve. Nothing was changed. ` +
    `A single call that names a model, such as one image, is not a pin and needs no approval.`
  );
}

/**
 * Null when an agent may pin this model: it is routable, or the operator has
 * approved one pin of it (the grant is spent here). Fails open on a store that
 * cannot be read, so trouble in the store never refuses every pin.
 */
export function resolveAgentNotRoutablePinRefusal(params: {
  provider: string;
  model: string;
}): AgentNotRoutablePinRefusal | null {
  const candidate = modelKey(params.provider, params.model);
  try {
    if (!readNotRoutableModelKeys().has(candidate)) {
      return null;
    }
    if (redeemModelPinGrant(candidate)) {
      return null;
    }
  } catch {
    return null;
  }
  return { kind: "MODEL_NOT_ROUTABLE", candidate, message: formatNotRoutablePinRefusal(candidate) };
}

/**
 * A model a tool was handed as written (`provider/model`, a level on it),
 * answered like a pin: the refusal for a not-routable one, else null. A bare
 * id or an alias names no row here and is left to the tool's own resolution.
 */
export function resolveAgentNotRoutableRefRefusal(rawModel: unknown): AgentNotRoutablePinRefusal | null {
  if (typeof rawModel !== "string") {
    return null;
  }
  const ref = splitTrailingThinkingLevel(rawModel.trim()).ref;
  if (!ref.includes("/")) {
    return null;
  }
  const key = canonicalModelKey(ref);
  const slash = key.indexOf("/");
  return slash > 0 ? resolveAgentNotRoutablePinRefusal({ provider: key.slice(0, slash), model: key.slice(slash + 1) }) : null;
}
