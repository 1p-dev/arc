/**
 * Whether a chat can start on Auto now. Auto is offered only while a decision
 * model can answer (private-repo agent-model-choice PLAN, "Auto: the
 * decision model chooses"): the new-chat picker hides it otherwise, and a
 * spawn that asks for it is refused here rather than started on a choice that
 * can never be made. sessions.patch, the one writer of the start flag for the
 * spawns, asks this.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { resolveJudgementTarget } from "../../judge/service.js";
import { resolveAgentDir } from "../agent-scope.js";

export const AUTO_NEEDS_DECISION_MODEL =
  "Auto needs a decision model connected (Admin, Decision Models), and none can answer now: start the chat without auto, or name a model.";

/** Why a chat of this agent cannot start on Auto now, or undefined when it can. */
export function autoModelUnavailable(params: { cfg: PlayerOneConfig; agentId: string }): string | undefined {
  const target = resolveJudgementTarget({ cfg: params.cfg, agentDir: resolveAgentDir(params.cfg, params.agentId) });
  return target ? undefined : AUTO_NEEDS_DECISION_MODEL;
}
