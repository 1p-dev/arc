/**
 * The check a harness session's stored effort meets as its turn's controls are applied.
 */

import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import { DEFAULT_HARNESS_CHAT_MODELS_DEPS, type HarnessChatModelsDeps, harnessChatModels } from "./chat-models.js";

/**
 * The levels a harness session's turn may send for the model it sends, for the check a stored effort meets as the
 * turn's controls are applied (`acp/control-plane/manager.runtime-controls.ts`): a level set before its model, account
 * or allowed models changed, or by an older build or `/acp set`, is dropped there when it is not one of these
 * (security review of lane I, L-2). Undefined when they cannot be known now (the list is unreadable, or the harness's
 * levels are its model's own and no session has listed them yet), so nothing is dropped on a guess; empty for a
 * harness or a model that takes none.
 */
export async function harnessTurnEffortLevels(
  params: { cfg: PlayerOneConfig; sessionKey: string; meta: SessionAcpMeta },
  deps: HarnessChatModelsDeps = DEFAULT_HARNESS_CHAT_MODELS_DEPS,
): Promise<string[] | undefined> {
  const entry = { sessionId: "", updatedAt: 0, acp: params.meta } as SessionEntry;
  const models = await harnessChatModels({ cfg: params.cfg, sessionKey: params.sessionKey, entry }, deps);
  if (!models || models.source === "unreadable") {
    return undefined;
  }
  if (!models.efforts) {
    return [];
  }
  const levels = models.effortLevels ?? [];
  const definition = harnessDefinitionOf(models.harness);
  const levelsAreTheModels = definition?.effort.via === "acp-option" && definition.effort.levels.length === 0;
  return levels.length === 0 && levelsAreTheModels ? undefined : levels;
}
