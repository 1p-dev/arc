/**
 * Harness agents' model lists cleaned of a removed account's `@profile` entries (Use in Arc, T-1206): the third
 * removed-account pass, beside routing (`removed-account-entries.ts`) and the agents' config model chains
 * (`removed-account-agent-chains.ts`). A harness agent's row in `agent_harness` holds its allowed `models` and its
 * chosen default `model`; either can name `model@<router account>`, and a router account removed later leaves that
 * entry dead. Each dead entry leaves the list. A chosen model that names a removed account is cleared, so the agent
 * runs on its harness's own default again (and the row no longer says who set it).
 *
 * Written only through the store's public API (`listAgentHarnesses`, `setAgentHarness`), and only for rows that
 * change. Runs on each removal and at boot (for a removal that happened while this could not run). Never throws.
 */

import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listAgentHarnesses, setAgentHarness } from "../agent-harness/store.js";
import { isAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import { chainEntryProfile } from "./removed-account-entries.js";

const log = createSubsystemLogger("model-router");

export const REMOVED_ACCOUNT_HARNESS_MODELS_EVENT = "routing-removed-account-harness-models";

export type HarnessModelsCleanupDeps = {
  list: typeof listAgentHarnesses;
  set: typeof setAgentHarness;
};

const PRODUCTION_DEPS: HarnessModelsCleanupDeps = { list: listAgentHarnesses, set: setAgentHarness };

function namesRemoved(entry: string, isRemoved: (profileId: string) => boolean): boolean {
  const profile = chainEntryProfile(entry);
  return profile !== undefined && isRemoved(profile);
}

/**
 * Rewrite every harness row whose `models` or `model` names an account `isRemoved` says is gone. Returns the agent
 * ids changed. A log line names each.
 */
async function cleanHarnessModels(
  isRemoved: (profileId: string) => boolean,
  deps: HarnessModelsCleanupDeps,
): Promise<string[]> {
  const changed: string[] = [];
  for (const row of deps.list()) {
    const models = row.models.filter((entry) => !namesRemoved(entry, isRemoved));
    const modelDead = typeof row.model === "string" && namesRemoved(row.model, isRemoved);
    if (models.length === row.models.length && !modelDead) {
      continue;
    }
    await deps.set({
      ...row,
      models,
      model: modelDead ? null : row.model,
      modelSetBy: modelDead ? null : row.modelSetBy,
    });
    changed.push(row.agentId);
    log.info(
      `evt=${REMOVED_ACCOUNT_HARNESS_MODELS_EVENT} agent=${row.agentId} modelsDropped=${row.models.length - models.length} modelCleared=${modelDead}`,
    );
  }
  return changed;
}

/**
 * After the operator removed these accounts (`profiles.ts`): clean harness agents' models of them, leaving any the
 * runtime's store still holds (a removal from another agent's own store). Returns the agent ids changed.
 */
export async function cleanHarnessModelsAfterAccountsRemoved(
  removedProfileIds: readonly string[],
  deps: HarnessModelsCleanupDeps & { profileIdsInStore?: () => ReadonlySet<string> } = PRODUCTION_DEPS,
): Promise<string[]> {
  if (removedProfileIds.length === 0) {
    return [];
  }
  try {
    // With per-agent credential stores an account gone from one may live in another: nothing is known removed.
    if (!deps.profileIdsInStore && !isAuthSingleStoreEnabled()) {
      return [];
    }
    const held = deps.profileIdsInStore
      ? deps.profileIdsInStore()
      : new Set(Object.keys(ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }).profiles ?? {}));
    const gone = new Set(removedProfileIds.filter((id) => !held.has(id)));
    if (gone.size === 0) {
      return [];
    }
    return await cleanHarnessModels((id) => gone.has(id), deps);
  } catch (err) {
    log.warn(`evt=${REMOVED_ACCOUNT_HARNESS_MODELS_EVENT}-failed error=${formatErrorMessage(err)}`);
    return [];
  }
}

/**
 * The boot pass: entries naming an account the credential store no longer holds go. Skipped when the store holds no
 * accounts at all. Returns the agent ids changed (none on failure).
 */
export async function cleanHarnessModelsOfAccountsNotInStore(
  profileIdsInStore: ReadonlySet<string>,
  deps: HarnessModelsCleanupDeps = PRODUCTION_DEPS,
): Promise<string[]> {
  if (profileIdsInStore.size === 0) {
    return [];
  }
  try {
    return await cleanHarnessModels((id) => !profileIdsInStore.has(id), deps);
  } catch (err) {
    log.warn(`evt=${REMOVED_ACCOUNT_HARNESS_MODELS_EVENT}-failed error=${formatErrorMessage(err)}`);
    return [];
  }
}
