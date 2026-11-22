/**
 * A change of a coding-harness chat's model or effort through `sessions.patch` (`model` or `thinkingLevel` on a chat
 * with ACP metadata): the composer's model picker, a new chat's first-message pick (the agent RPC's session overrides,
 * which apply the same patch), and an agent's `models` switch.
 *
 * The routing arms of the ordinary model arm do not apply: a harness reaches its models through Arc's endpoint on its
 * own list and routing profile, not the chat's routing, so the check is the chat's list (`harnessChatModels`, the list
 * the picker shows), and for an agent's change the operator's rules on models kept out of automatic use, with their
 * one yes spent as the pin is written (`write.ts`). An accepted change writes the session's model where the ACP control plane reads it
 * (`acp.runtimeOptions.model`, as `/acp model` does), and its next turn sends it to the harness
 * (`session/set_config_option`, `manager.runtime-controls.ts`). It also writes the chat's pin as any chat's
 * (`providerOverride`/`modelOverride`), which the picker and the chat's read-backs show; the two are written together
 * (`agents/harness-chat-model/write.ts`). Clearing it (`model: null`) puts the session back on the agent's default.
 * The effort is checked against the levels the chat's model takes and written where the control plane reads it, by
 * the same write; Arc's own thinking level is not the harness's, so the ordinary effort arms do not run for it.
 */

import { harnessChatModels } from "../agents/harness-chat-model/chat-models.js";
import { writeHarnessChatModel } from "../agents/harness-chat-model/write.js";
import type { AgentNotRoutablePinRefusal } from "../agents/model-pin-approval.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelInitiatedBy, SessionEntry } from "../config/sessions/types.js";

export type HarnessChatModelPatch =
  | { kind: "not-harness" }
  | { kind: "applied"; modelChanged: boolean }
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
    /** Left out: the model is unchanged. */
    model?: string | null;
    /** Left out: the effort is unchanged. */
    effort?: string | null;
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
    ...(params.model !== undefined ? { model: params.model } : {}),
    ...(params.effort !== undefined ? { effort: params.effort } : {}),
    ...(params.initiatedBy ? { initiatedBy: params.initiatedBy } : {}),
  });
  return outcome.kind === "applied" ? { kind: "applied", modelChanged: params.model !== undefined } : outcome;
}
