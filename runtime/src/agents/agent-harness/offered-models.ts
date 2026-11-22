/**
 * The models each account offers a harness agent, for its page's Model section
 * and for the check a change of its default or allowed models passes
 * (`update.ts`): the same list the chat's model picker offers, from the one
 * function that makes it (`harness-chat-model/chat-models.ts`), so the page and
 * the picker never disagree.
 *
 * The chat's list starts with the agent's own `harness.models`, which is what
 * the page lets a person narrow, so this asks the function about the agent as
 * if it named none and had no default: what is left is what its account serves
 * (Arc's endpoint's models for `arc`, the harness's own list or the catalogue's
 * for `own`) and what Automatic means now (the route's model, with no default
 * set). Nothing is started: there is no session, so nothing is read from one.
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
  /** The models Arc's endpoint serves it, as `provider/model`: its list on Arc's accounts. */
  arc: string[];
  /** The models its own sign-in offers, as `provider/model`: its list on its own login. */
  own: string[];
  /** What a chat with no default runs on now, as `provider/model`, when it is known. */
  automatic?: string;
  /**
   * The effort levels each model takes on each account, in the harness's own words (`chat-efforts.ts`): the levels its
   * default effort may be, for the model its default names. Absent for a harness that takes no effort at all; a model
   * with an empty list takes none.
   */
  efforts?: { arc: Record<string, string[]>; own: Record<string, string[]> };
  /** The levels Automatic takes on each account: those of the model a chat with no default runs on. */
  automaticEfforts?: { arc: string[]; own: string[] };
};

/** A key the lookups can read as an ACP chat's, and no session holds. */
function settingsSessionKey(agentId: string): string {
  return `agent:${agentId}:acp:settings`;
}

async function offeredOn(
  account: AgentHarnessRow["account"],
  params: { cfg: PlayerOneConfig; row: AgentHarnessRow },
  deps: HarnessChatModelsDeps,
): Promise<HarnessChatModels | undefined> {
  const asked: AgentHarnessRow = { ...params.row, account, model: null, models: [] };
  return await harnessChatModels(
    { cfg: params.cfg, sessionKey: settingsSessionKey(params.row.agentId) },
    { ...deps, row: () => asked },
  );
}

export async function harnessOfferedModels(
  params: { cfg: PlayerOneConfig; row: AgentHarnessRow },
  deps: HarnessChatModelsDeps = DEFAULT_HARNESS_CHAT_MODELS_DEPS,
): Promise<HarnessOfferedModels> {
  const [arc, own] = await Promise.all([offeredOn("arc", params, deps), offeredOn("own", params, deps)]);
  // What Automatic means is what the agent's own account would run, with no default of its own.
  const automatic = (params.row.account === "arc" ? arc : own)?.agentDefault;
  return {
    arc: arc?.models ?? [],
    own: own?.models ?? [],
    ...(automatic ? { automatic } : {}),
    // Present only where the harness takes an effort at all: both lists say so, or neither does.
    ...(arc?.efforts && own?.efforts
      ? {
          efforts: { arc: arc.efforts, own: own.efforts },
          automaticEfforts: { arc: arc.effortLevels ?? [], own: own.effortLevels ?? [] },
        }
      : {}),
  };
}

/**
 * Why a default or allowed model is not one the account offers, or undefined
 * when it is, or when the account's list is empty (nothing says what it offers,
 * so the harness or the endpoint answers for any model). Names what is offered,
 * which is how an agent learns the list. Pure.
 */
export function offeredModelRefusal(params: {
  account: AgentHarnessRow["account"];
  offered: HarnessOfferedModels;
  /** The default and the allowed models after the change, only those it changes. */
  changed: readonly string[];
  harnessName: string;
}): string | undefined {
  const list = params.account === "arc" ? params.offered.arc : params.offered.own;
  if (list.length === 0) {
    return undefined;
  }
  const missing = params.changed.filter((ref) => !list.includes(ref));
  if (missing.length === 0) {
    return undefined;
  }
  const accounts = params.account === "arc" ? "Arc's accounts" : "its own sign-in";
  return `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not offered to ${params.harnessName} on ${accounts}. Offered: ${list.join(", ")}.`;
}
