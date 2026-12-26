/**
 * Whether a chat can start on Auto now. Auto is offered only while a decision
 * model can answer (private-repo agent-model-choice PLAN, "Auto: the
 * decision model chooses"), and only while it has a chat model to choose that
 * the rule lets run by itself (canon/model-routability.ts; Frank, 2026-11-14:
 * "it ONLY works with routable stuff, and it should not even start or be an
 * option if there are no routable accounts or models"). The new-chat picker
 * and the Auto pick switch read the same answer through `models.purposes`;
 * a spawn that asks for Auto is refused here rather than started on a choice
 * that can never be made. sessions.patch, the one writer of the start flag
 * for the spawns, asks this, and the run path asks `autoHasRoutableChoice`
 * before Auto starts.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { resolveJudgementTarget } from "../../judge/service.js";
import { resolveAgentDir } from "../agent-scope.js";
import { autoProvidersInRoutingOrder } from "../routing/router.js";
import type { ResolvedPoolRef } from "../routing/session-pool-rule.js";
import { readOperatorIgnoredModelKeys } from "../routing/store.js";
import { runOutsideAnyTurn } from "../turn-use-scope.js";
import { autoModelChoices, autoModelRowsForProvider } from "./candidates.js";

export const AUTO_NEEDS_DECISION_MODEL =
  "Auto needs a decision model connected (Admin → Routing & Models → Other Uses → Decisions), and none can answer now: start the chat without auto, or name a model.";

export const AUTO_NEEDS_ROUTABLE_MODEL =
  "Auto chooses only among chat models used automatically, and none is now (every account or model is kept out of automatic use): start the chat without auto, or name a model.";

/**
 * Whether Auto has any chat model to choose: the instance's whole choice, asked of the one rule as Auto asks it
 * (`autoProvidersInRoutingOrder`'s `routable`, the operator's ignored models left out). Uses structural availability
 * so temporary cooldowns do not hide Auto from the picker with a misleading "kept out" message while live Auto
 * selection still excludes cooling accounts at choice time.
 */
export function autoHasRoutableChoice(
  cfg: PlayerOneConfig,
  opts?: { resolvedPool?: ResolvedPoolRef; poolId?: string; agentId?: string; projectId?: string },
): boolean {
  const auto = autoProvidersInRoutingOrder(cfg, { ...opts, availability: "structural" });
  return (
    autoModelChoices({
      providers: auto.providers,
      routable: auto.routable,
      ignored: readOperatorIgnoredModelKeys(),
      kindOf: () => undefined,
      rowsOf: (provider) => autoModelRowsForProvider(provider),
    }).length > 0
  );
}

/** Why a chat of this agent cannot start on Auto now, or undefined when it can. */
export function autoModelUnavailable(params: {
  cfg: PlayerOneConfig;
  agentId: string;
  resolvedPool?: ResolvedPoolRef;
  poolId?: string;
  projectId?: string;
}): string | undefined {
  if (
    !autoHasRoutableChoice(params.cfg, {
      agentId: params.agentId,
      ...(params.resolvedPool ? { resolvedPool: params.resolvedPool } : {}),
      ...(params.poolId ? { poolId: params.poolId } : {}),
      ...(params.projectId ? { projectId: params.projectId } : {}),
    })
  ) {
    return AUTO_NEEDS_ROUTABLE_MODEL;
  }
  // Whether the install has a decision model at all, for no turn (T-1207): a status, no key, asked when a chat is put on
  // Auto (an agent's start through sessions.patch, a worker's spawn), which reaches here with no turn of its own. Each
  // turn's own ask is judged by that turn (`askAutoBeforeTurn`), and keeps routing's model when it is refused.
  const target = runOutsideAnyTurn(() =>
    resolveJudgementTarget({ cfg: params.cfg, agentDir: resolveAgentDir(params.cfg, params.agentId) }),
  );
  return target ? undefined : AUTO_NEEDS_DECISION_MODEL;
}
