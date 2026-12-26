/**
 * The model and effort a coding-harness chat's next turn runs at, for the answer to a change of either
 * (`sessions.patch`, which an agent's `models` switch reports from). Arc's own route and thinking ladder say nothing
 * about a harness: an answer read from them named the agent's routed default and its level, whatever the chat ran.
 *
 * What the chat was set to comes first, since its next turn is sent that; where nothing was set, what the open session
 * reports. A part nobody knows is left out rather than guessed.
 */
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { sessionEffortOf } from "./chat-efforts.js";
import { harnessTurnModel } from "./chat-models.js";
import { recordedHarnessRequestedModelRef } from "./recorded-model.js";

export type HarnessNextTurn = { provider?: string; model?: string; effort?: string };

export async function harnessNextTurn(
  params: { cfg: PlayerOneConfig; sessionKey: string; meta: SessionAcpMeta },
  readTurnModel: typeof harnessTurnModel = harnessTurnModel,
): Promise<HarnessNextTurn> {
  const setRef = recordedHarnessRequestedModelRef(params.meta);
  const setEffort = sessionEffortOf(params.meta);
  const now = setRef && setEffort ? undefined : await readTurnModel(params);
  const nowRef = now ? `${now.provider}/${now.model}` : undefined;
  const ref = setRef ?? nowRef;
  // The level the session reports is the running model's: it says nothing of another model the next turn moves to.
  const effort = setEffort ?? (ref === nowRef ? now?.effort : undefined);
  const slash = ref?.indexOf("/") ?? -1;
  return {
    ...(ref && slash > 0 ? { provider: ref.slice(0, slash), model: ref.slice(slash + 1) } : {}),
    ...(effort ? { effort } : {}),
  };
}
