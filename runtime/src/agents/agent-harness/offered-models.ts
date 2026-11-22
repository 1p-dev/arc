/**
 * The models Arc's endpoint offers a harness agent, for its page's Model section
 * and for the check a change of its default or allowed models passes
 * (`update.ts`): the same list the chat's model picker offers, from the one
 * function that makes it (`harness-chat-model/chat-models.ts`), so the page and
 * the picker never disagree.
 *
 * The chat's list starts with the agent's own `harness.models`, which is what
 * the page lets a person narrow, so this asks the function about the agent as
 * if it named none and had no default: what is left is what Arc's endpoint serves
 * it through its routing profile, and what Automatic means now (its profile's or
 * its route's model, with no default set). Nothing is started: there is no
 * session, so nothing is read from one.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import {
  DEFAULT_HARNESS_CHAT_MODELS_DEPS,
  type HarnessChatModels,
  type HarnessChatModelsDeps,
  harnessChatModels,
} from "../harness-chat-model/chat-models.js";
import type { AgentHarnessRow } from "./store.js";

export type HarnessOfferedModels = {
  /** The models Arc's endpoint serves it, as `provider/model`. */
  models: string[];
  /** What a chat with no default runs on now, as `provider/model`, when it is known. */
  automatic?: string;
  /**
   * The effort levels each model takes, in the harness's own words (`chat-efforts.ts`): the levels its default effort
   * may be, for the model its default names. Absent for a harness that takes no effort at all; a model with an empty
   * list takes none.
   */
  efforts?: Record<string, string[]>;
  /** The levels Automatic takes: those of the model a chat with no default runs on. */
  automaticEfforts?: string[];
};

/** A key the lookups can read as an ACP chat's, and no session holds. */
function settingsSessionKey(agentId: string): string {
  return `agent:${agentId}:acp:settings`;
}

export async function harnessOfferedModels(
  params: { cfg: PlayerOneConfig; row: AgentHarnessRow },
  deps: HarnessChatModelsDeps = DEFAULT_HARNESS_CHAT_MODELS_DEPS,
): Promise<HarnessOfferedModels> {
  const asked: AgentHarnessRow = { ...params.row, model: null, models: [] };
  const offered: HarnessChatModels | undefined = await harnessChatModels(
    { cfg: params.cfg, sessionKey: settingsSessionKey(params.row.agentId) },
    { ...deps, row: () => asked },
  );
  return {
    models: offered?.models ?? [],
    // What Automatic means is what the agent would run with no default of its own.
    ...(offered?.agentDefault ? { automatic: offered.agentDefault } : {}),
    ...(offered?.efforts ? { efforts: offered.efforts, automaticEfforts: offered.effortLevels ?? [] } : {}),
  };
}

/**
 * Why a default or allowed model is not one Arc's endpoint offers the agent, or undefined when it is, or when the list
 * is empty (nothing says what it offers, so the endpoint answers for any model). Names what is offered, which is how an
 * agent learns the list. Pure.
 */
export function offeredModelRefusal(params: {
  offered: HarnessOfferedModels;
  /** The default and the allowed models after the change, only those it changes. */
  changed: readonly string[];
  harnessName: string;
}): string | undefined {
  const list = params.offered.models;
  if (list.length === 0) {
    return undefined;
  }
  const missing = params.changed.filter((ref) => !list.includes(ref));
  if (missing.length === 0) {
    return undefined;
  }
  return `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not offered to ${params.harnessName} through Arc. Offered: ${list.join(", ")}.`;
}
