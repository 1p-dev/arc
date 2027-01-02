/**
 * A model that bills on an account that otherwise adds nothing to a bill follows its account while that is on for chat.
 * On one that is off, and always for a model a local Ollama passes on to Ollama Cloud, it is used by itself only with the
 * operator's yes to that model (`agents/auth-profiles/routability.ts`, `modelWaitsForYes`). A coding harness reaches one through its routing profile,
 * its rule or a background model it names itself, so its pool asks here, for the model each request is served with.
 *
 * Without the yes the account is left out for that request. When nothing else serves it, the operator is asked on a
 * `model-allow` card in the harness's chat and the request is refused, saying so. A model a person picked for the chat,
 * or set as its agent's default, is their own choice and is not asked about.
 */

import { accountUseSubject } from "../../agents/auth-profiles/account-use-refusal.js";
import { accountOwnerBillingSetting } from "../../agents/auth-profiles/owner-billing-read.js";
import { isKeylessStoredProfile, modelWaitsForYes } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { virtualAccountServesModel } from "../../agents/auth-profiles/virtual-account-fields.js";
import { runsOnOllamaCloud } from "../../agents/ollama-defaults.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { findOwnerBillingModelEntry } from "../../canon/owner-billing.js";
import type { ModelAllowAccount } from "../../canon/permission-requests.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listPermissionRequests, raisePermissionRequest } from "../../permission-requests/registry.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import type { HarnessCaller } from "./caller.js";

const log = createSubsystemLogger("gateway/harness-pool");

/** The model a request is served with. */
export type RequestedModel = { provider: string; modelId: string };

/** The request's model waits for the operator's yes. 403, so a harness shows it rather than trying again by itself. */
export class ModelWaitsForYesError extends ProtocolRequestError {
  constructor(message: string) {
    super(403, message);
  }
}

/** Whether the model is the one a person chose for this chat (`HarnessCaller.personModel`). */
export function isPersonsModel(caller: Pick<HarnessCaller, "personModel"> | undefined, model: RequestedModel): boolean {
  const own = caller?.personModel;
  if (!own) {
    return false;
  }
  const same = (id: string) => id.trim().toLowerCase() === model.modelId.trim().toLowerCase();
  if (own.provider) {
    return normalizeProviderId(own.provider) === normalizeProviderId(model.provider) && same(own.id);
  }
  // A bare name is a model's id, or its name in a harness's own vocabulary.
  return (
    same(own.id) ||
    curatedRowsForProvider(model.provider).some(
      (row) => same(row.id) && Object.values(row.harnessNames ?? {}).includes(own.id),
    )
  );
}

/** The accounts of `profileIds` on which the model waits for the operator's yes for chat. */
export function accountsWaitingForModelYes(
  store: AuthProfileStore,
  profileIds: readonly string[],
  model: RequestedModel,
): string[] {
  return profileIds.filter(
    (id) =>
      virtualAccountServesModel(store.profiles[id], model.modelId) &&
      modelWaitsForYes(store, id, "chat", model.modelId, model.provider),
  );
}

/** Those accounts as a card names them, each with when the model's billing on it was set, where someone set it. */
export function accountsOnCard(
  store: AuthProfileStore,
  profileIds: readonly string[],
  modelId: string,
): ModelAllowAccount[] {
  return profileIds.map((profileId) => {
    const setAt = findOwnerBillingModelEntry(accountOwnerBillingSetting(store, profileId), modelId)?.at;
    const ollamaCloud = isKeylessStoredProfile(store, profileId) && runsOnOllamaCloud(modelId);
    return {
      profileId,
      label: accountUseSubject(store, profileId).slice(0, 120),
      ...(setAt ? { setAt } : {}),
      ...(ollamaCloud ? { ollamaCloud: true as const } : {}),
    };
  });
}

/**
 * Ask the operator for the model on a card in the harness's chat, and answer what the request is told. A card already
 * waiting is not raised twice, and after a No in this chat the same model is not asked about again until its billing is
 * set anew.
 */
export async function askForModelYes(params: {
  store: AuthProfileStore;
  caller: Pick<HarnessCaller, "sessionKey" | "agentId">;
  model: RequestedModel;
  /** The accounts it waits on. */
  profileIds: readonly string[];
}): Promise<string> {
  const { store, caller, model } = params;
  const rowKey = `${model.provider}/${model.modelId}`;
  const accounts = accountsOnCard(store, params.profileIds, model.modelId);
  const waits = modelWaitsText(model, accounts);
  const asked = JSON.stringify(accounts.map(({ profileId, setAt }) => [profileId, setAt]));
  const last = listPermissionRequests().find(
    ({ change, sessionKey }) =>
      sessionKey === caller.sessionKey &&
      change.kind === "model-allow" &&
      change.rowKey === rowKey &&
      JSON.stringify((change.accounts ?? []).map(({ profileId, setAt }) => [profileId, setAt])) === asked,
  );
  if (last?.status === "denied") {
    return `${waits} The operator said no to it in this chat. Use another model.`;
  }
  const raised =
    last?.status === "pending"
      ? { ok: true as const }
      : await raisePermissionRequest({
          requesterId: caller.agentId?.trim() || resolveAgentIdFromSessionKey(caller.sessionKey),
          change: {
            kind: "model-allow",
            routingKind: "chat",
            provider: model.provider,
            rowKey,
            label:
              curatedRowsForProvider(model.provider).find((row) => row.id === model.modelId)?.name ?? model.modelId,
            accounts,
          },
          reason:
            "The coding harness in this chat reached this model through its routing or a background call. Once you approve, Arc's own chats may use it without asking too.",
          sessionKey: caller.sessionKey,
        }).catch((error: unknown) => ({ ok: false as const, reason: formatErrorMessage(error) }));
  if (!raised.ok) {
    log.warn(`evt=harness-model-yes-not-asked session=${caller.sessionKey} model=${rowKey} reason=${raised.reason}`);
    return `${waits} The operator could not be asked now (${raised.reason}).`;
  }
  return `${waits} The operator was asked on a card. Try again once they allow it, or use another model.`;
}

/** Why the request was not sent, before what is said about asking. */
export function modelWaitsText(
  model: RequestedModel,
  accounts: readonly Pick<ModelAllowAccount, "ollamaCloud">[],
): string {
  const ref = `${model.provider}/${model.modelId}`;
  return accounts.every((account) => account.ollamaCloud)
    ? `${ref} runs on Ollama Cloud, where it can add to your bill, and waits for the operator's yes, so nothing was sent.`
    : `${ref} is set to Pay per use and waits for the operator's yes, so nothing was sent.`;
}
