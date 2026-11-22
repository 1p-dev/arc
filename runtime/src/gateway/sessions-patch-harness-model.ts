/**
 * A change of a coding-harness chat's model through `sessions.patch` (`model` on a chat with ACP metadata): the
 * composer's model picker, a new chat's first-message pick (the agent RPC's session overrides, which apply the same
 * patch), and an agent's `models` switch.
 *
 * The routing arms of the ordinary model arm do not apply: a harness reaches its models through its own account (Arc's
 * endpoint or its own login), not the chat's routing, so the check is the chat's list (`harnessChatModels`, the list
 * the picker shows), and for an agent's change the operator's rules on models kept out of automatic use, with their
 * one yes spent as the pin is written (`write.ts`). An accepted change writes the session's model where the ACP control plane reads it
 * (`acp.runtimeOptions.model`, as `/acp model` does), and its next turn sends it to the harness
 * (`session/set_config_option`, `manager.runtime-controls.ts`). It also writes the chat's pin as any chat's
 * (`providerOverride`/`modelOverride`), which the picker and the chat's read-backs show; the two are written together
 * (`agents/harness-chat-model/write.ts`). Clearing it (`model: null`) puts the session back on the agent's default.
 */

import { harnessChatModels } from "../agents/harness-chat-model/chat-models.js";
import { writeHarnessChatModel } from "../agents/harness-chat-model/write.js";
import type { AgentNotRoutablePinRefusal } from "../agents/model-pin-approval.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelInitiatedBy, SessionEntry } from "../config/sessions/types.js";

export type HarnessChatModelPatch =
  | { kind: "not-harness" }
  | { kind: "applied" }
  | { kind: "refused"; message: string }
  /** An agent's change the operator's rules keep out: answered as the ordinary pin's refusal is, the row unchanged. */
  | { kind: "pin-refused"; refusal: AgentNotRoutablePinRefusal };

export async function applyHarnessChatModelPatch(
  params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    /** The row as it was before this patch, and the one the patch is writing. */
    existing: SessionEntry | undefined;
    next: SessionEntry;
    model: string | null;
    initiatedBy?: ModelInitiatedBy;
  },
  readModels: typeof harnessChatModels = harnessChatModels,
): Promise<HarnessChatModelPatch> {
  const { existing, next } = params;
  if (!existing?.acp || !next.acp) {
    return { kind: "not-harness" };
  }
  const models = await readModels({ cfg: params.cfg, sessionKey: params.sessionKey, entry: existing });
  if (!models) {
    return { kind: "not-harness" };
  }
  const outcome = writeHarnessChatModel({
    next,
    models,
    model: params.model,
    ...(params.initiatedBy ? { initiatedBy: params.initiatedBy } : {}),
  });
  return outcome.kind === "applied" ? { kind: "applied" } : outcome;
}
