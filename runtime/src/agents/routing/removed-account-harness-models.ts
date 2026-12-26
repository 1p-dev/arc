/**
 * Harness agents' model lists cleaned of a removed account's `@profile` entries (Use in Arc, T-1206): the third
 * removed-account pass, beside routing (`removed-account-entries.ts`) and the agents' config model chains
 * (`removed-account-agent-chains.ts`). A harness agent's row in `agent_harness` holds its allowed `models` and its
 * chosen default `model`; either can name `model@<router account>`, and a router account removed later leaves that
 * entry dead. A dead entry leaves the list only while another entry stays: an empty list would allow any model. The
 * chosen model, and who set it, are always kept: a start on an account removed in Arc is refused and says so, and
 * never goes on with the harness's own default.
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
import { isRemovedAccount } from "./removed-accounts.js";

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
 * Drop dead entries from a harness row's `models` list only while at least one other entry remains.
 * `model` and `modelSetBy` are always kept so a removed account refuses at session start rather than
 * falling back to the harness default, and a list that would be emptied stays as written so it never
 * becomes `[]` ("any model").
 */
async function cleanHarnessModels(
  isRemoved: (profileId: string) => boolean,
  deps: HarnessModelsCleanupDeps,
): Promise<string[]> {
  const changed: string[] = [];
  for (const row of deps.list()) {
    const surviving = row.models.filter((entry) => !namesRemoved(entry, isRemoved));
    const models = surviving.length > 0 ? surviving : row.models;
    if (models.length === row.models.length) {
      continue;
    }
    await deps.set({
      ...row,
      models,
    });
    changed.push(row.agentId);
    log.info(
      `evt=${REMOVED_ACCOUNT_HARNESS_MODELS_EVENT} agent=${row.agentId} modelsDropped=${row.models.length - models.length} modelCleared=false`,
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
 * The boot pass: drops dead entries from `models` only when the account has a `removed_accounts` record (in
 * single-store mode) and at least one other entry survives. `model`/`modelSetBy` are kept. Skipped when the
 * store holds no accounts at all or in per-agent store mode.
 */
export async function cleanHarnessModelsOfAccountsNotInStore(
  profileIdsInStore: ReadonlySet<string>,
  deps: HarnessModelsCleanupDeps = PRODUCTION_DEPS,
): Promise<string[]> {
  if (profileIdsInStore.size === 0 || !isAuthSingleStoreEnabled()) {
    return [];
  }
  try {
    return await cleanHarnessModels(
      (id) => !profileIdsInStore.has(id) && isRemovedAccount(id, profileIdsInStore),
      deps,
    );
  } catch (err) {
    log.warn(`evt=${REMOVED_ACCOUNT_HARNESS_MODELS_EVENT}-failed error=${formatErrorMessage(err)}`);
    return [];
  }
}
