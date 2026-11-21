/**
 * A change of a coding-harness chat's model through `sessions.patch` (`model` on a chat with ACP metadata): the
 * composer's model picker, a new chat's first-message pick (the agent RPC's session overrides, which apply the same
 * patch), and an agent's `models` switch.
 *
 * The routing arms of the ordinary model arm do not apply: a harness reaches its models through its own account (Arc's
 * endpoint or its own login), not the chat's routing, so the one check is the chat's list (`harnessChatModels`, the
 * list the picker shows). An accepted change writes the session's model where the ACP control plane reads it
 * (`acp.runtimeOptions.model`, as `/acp model` does), and its next turn sends it to the harness
 * (`session/set_config_option`, `manager.runtime-controls.ts`). It also writes the chat's pin as any chat's
 * (`providerOverride`/`modelOverride`), which the picker and the chat's read-backs show; the two are written here
 * together. Clearing it (`model: null`) puts the session back on the agent's default model.
 */

import {
  harnessChatModelRef,
  harnessChatModelRefusal,
  harnessChatModels,
} from "../agents/harness-chat-model/chat-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelInitiatedBy, SessionEntry } from "../config/sessions/types.js";
import { applyModelOverrideToSessionEntry } from "../sessions/model-overrides.js";

export type HarnessChatModelPatch =
  | { kind: "not-harness" }
  | { kind: "applied" }
  | { kind: "refused"; message: string };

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
  applyModelOverrideToSessionEntry({
    entry: next,
    selection: { provider: ref.slice(0, slash), model: ref.slice(slash + 1) },
    ...actor,
  });
  setSessionModel(next, ref);
  return { kind: "applied" };
}
