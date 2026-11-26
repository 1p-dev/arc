/**
 * The model a coding-harness chat's session row records it runs, as a `provider/model` ref, for reads that cannot ask
 * the session's open handle (the sessions list, `gateway/session-utils.ts`). A harness chat keeps its model on its ACP
 * meta, not in the row's `model`/`modelOverride`: a start (`acp-spawn.ts`, a `teammate` start's) writes only
 * `acp.runtimeOptions.model`, and only a later change of model writes the pin beside it (`write.ts`), so a reader of those fields alone falls through to the agent's route and names a model the chat
 * never ran (T-6c1d8e2f9a47: Antigravity chats on Gemini 4 Neon listed as the instance default, Claude Sonnet 5.5).
 *
 * The order is `harnessTurnModel`'s, less the open handle: the model the harness last said it runs, then the one the
 * chat was set to. A harness on its own sign-in names its models in its own words, read through its definition
 * (`ownModelRefOf`), so a model with no catalogue row still reads as its own ref. Any other harness's reported name is
 * in its own namespace, not a ref (`SessionAcpMeta.currentModel`), so only the model it was set to is read. Pure.
 */

import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { isHarnessModelRef } from "./model-ref.js";
import { ownModelRefOf } from "./own-chat-models.js";

/** The session's recorded model as `provider/model`, or undefined for a session on no harness or with none recorded. */
export function recordedHarnessModelRef(meta: SessionAcpMeta | undefined): string | undefined {
  const definition = harnessDefinitionOf(meta?.agent);
  if (!meta || !definition) {
    return undefined;
  }
  const set = meta.runtimeOptions?.model?.trim();
  if (definition.models.own) {
    return ownModelRefOf(definition, meta.currentModel) ?? ownModelRefOf(definition, set);
  }
  return set && isHarnessModelRef(set) ? set : undefined;
}
