/**
 * The account the operator named beside the Gmail hook's model (`hooks.gmail.model`, `provider/model@account`), for
 * mail that came in at that hook. Naming it is a pick, so one that is only when picked serves the run. An account that
 * a job, a webhook's request, a default or a rule names is chosen by the existing rules.
 */

import { isOnForChat } from "../../agents/auth-profiles/payer-affinity.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { modelKey } from "../../agents/model-key.js";

type Selection = { provider: string; model: string; profileId?: string; accountNamedByPerson?: true };

/** The account, when it serves only because a person picked it. One that is on for chat needs no pick to serve. */
export function keptAccountNamedByPerson(selection: Selection, store: AuthProfileStore): string | undefined {
  const named = selection.accountNamedByPerson ? selection.profileId?.trim() : undefined;
  return named && store.profiles[named] && !isOnForChat(store, named, selection.model, selection.provider)
    ? named
    : undefined;
}

/** The pick as the run is told it, for the model it was named with alone: no fallback is paid by that account. */
export function personNamedAuthFor(params: {
  selection: Selection;
  named: string | undefined;
  provider: string;
  model: string;
  allowedProfileIds: readonly string[] | undefined;
}): { authProfileId: string; authProfileIdSource: "user" } | undefined {
  const { selection, named } = params;
  return named &&
    params.allowedProfileIds?.includes(named) &&
    modelKey(params.provider, params.model) === modelKey(selection.provider, selection.model)
    ? { authProfileId: named, authProfileIdSource: "user" }
    : undefined;
}
