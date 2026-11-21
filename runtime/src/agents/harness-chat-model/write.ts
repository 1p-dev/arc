/**
 * The one write of a coding-harness chat's model, for `sessions.patch` (`gateway/sessions-patch-harness-model.ts`) and
 * a typed `/model` (`auto-reply/reply/directive-handling.harness-model.ts`): the session's model where the ACP control
 * plane reads it (`acp.runtimeOptions.model`, as `/acp model` writes it), which its next turn sends to the harness, and
 * the chat's pin beside it (`providerOverride`/`modelOverride`), which the picker and the chat's read-backs show.
 */

import type { ModelInitiatedBy, SessionEntry } from "../../config/sessions/types.js";
import { applyModelOverrideToSessionEntry } from "../../sessions/model-overrides.js";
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
 * Pure: the change written on `next` (a harness chat's row) when `models` allows it, or why not. `model: null` puts
 * the session back on the agent's default model.
 */
export function writeHarnessChatModel(params: {
  next: SessionEntry;
  models: HarnessChatModels;
  model: string | null;
  initiatedBy?: ModelInitiatedBy;
}): { kind: "applied"; ref?: string } | { kind: "refused"; message: string } {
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
  applyModelOverrideToSessionEntry({
    entry: next,
    selection: { provider: ref.slice(0, slash), model: ref.slice(slash + 1) },
    ...actor,
  });
  setSessionModel(next, ref);
  return { kind: "applied", ref };
}

