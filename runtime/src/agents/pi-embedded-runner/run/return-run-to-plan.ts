import { standingAccountMove } from "../../../config/sessions/account-move.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { returnToPlanAccount } from "../../auth-profiles/return-to-plan.js";
import type { AuthProfileStore } from "../../auth-profiles/types.js";
import { log } from "../logger.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";
import { persistSessionAccountMove } from "./session-last-turn-store.js";
import { isRepeatableSessionTurn } from "./session-last-turn.js";

/**
 * A message that waited behind a turn starts one of its own without its chat's account being settled again, so a chat
 * that is always written to while it works would stay on an account that bills per use long after its plan can serve.
 * Its row goes back to the plan here, by the same rules as at any turn's start (`auth-profiles/return-to-plan.ts`), and
 * the run then starts on the chat's account (`followAccountMove`). Never for a turn that goes on.
 */
export async function returnRunToPlan(
  run: RunEmbeddedPiAgentParams,
  deps: {
    readRow: () => SessionEntry | undefined;
    readStore: () => AuthProfileStore;
    persist?: typeof persistSessionAccountMove;
  },
): Promise<void> {
  const provider = run.provider?.trim();
  if (
    !provider ||
    !isRepeatableSessionTurn(run) ||
    run.authProfileIdSource === "user" ||
    run.keepSessionAccount ||
    run.isFallbackRetry ||
    run.resumeFailedTurn
  ) {
    return;
  }
  // Named by the turn's route, or in the model of the chat or of a thread's parent.
  const named = run.routeAccount?.profileId ?? run.pickedAccountId;
  try {
    const row = deps.readRow();
    const from = standingAccountMove(row)?.to;
    if (!row || !from) {
      return;
    }
    const to = returnToPlanAccount({
      entry: { ...row },
      ...(run.config ? { cfg: run.config } : {}),
      store: deps.readStore(),
      provider,
      ...(run.model ? { modelId: run.model } : {}),
      ...(run.poolId ? { poolId: run.poolId } : {}),
      ...(named ? { namedByRoute: named } : {}),
      mayUseReserved: row.role === "manager",
    });
    if (!to || (run.allowedProfileIds && !run.allowedProfileIds.includes(to))) {
      return;
    }
    await (deps.persist ?? persistSessionAccountMove)({
      config: run.config,
      sessionKey: run.sessionKey,
      ...(run.agentId ? { agentId: run.agentId } : {}),
      from,
      to,
      cause: "back_to_plan",
    });
  } catch (error) {
    // The run starts on the account it was handed.
    log.warn(`evt=return_run_to_plan_failed error=${error instanceof Error ? error.name : typeof error}`);
  }
}
