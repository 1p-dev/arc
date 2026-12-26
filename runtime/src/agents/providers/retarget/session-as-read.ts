// A chat's pins with the redirects for moved accounts and models applied
// (`migrated_profiles`, `migrated_model_refs`, the trial's own provider), for
// the checks before a removal: a chat that still holds the old id of an account
// that moved is not listed under the account it left. A pin on an account that
// is still stored is never followed: a redirect can outlive an account that
// came back under its old id, and removing that one asks about its chats. A
// copy: the stored chat is not changed.

import { playerOneLegacyTrialModelRef } from "../../../canon/player-one-plans.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { redirectMigratedSessionModelPin } from "../../../sessions/migrated-model-pin.js";
import { redirectMigratedSessionAccount } from "../../../sessions/session-account.js";
import type { RetargetStores } from "./retarget.js";
import { pinnedModelParts } from "./session-entry.js";

/** Whether the chat names an account that is stored now, as its account or behind its model (`model@account`). */
function namesStoredAccount(entry: SessionEntry, accounts: ReadonlySet<string>): boolean {
  const behindModel = pinnedModelParts(entry.modelOverride).profile;
  return [entry.authProfileOverride?.trim(), behindModel].some((id) => id !== undefined && accounts.has(id));
}

function sessionEntryAsRead(stored: SessionEntry, accounts: ReadonlySet<string>): SessionEntry {
  const entry = { ...stored };
  if (!namesStoredAccount(stored, accounts)) {
    redirectMigratedSessionModelPin({ entry, hasProfile: (id) => accounts.has(id) });
    redirectMigratedSessionAccount({ entry });
    // A harness session's account stays as stored: moved, it would be kept under the account's own provider, and the
    // check of the router it runs through would no longer find it.
    entry.harnessAccounts = stored.harnessAccounts;
  }
  // The trial's model has one provider now, whichever account the chat names.
  const provider = entry.providerOverride?.trim();
  const trial =
    provider && entry.modelOverride
      ? playerOneLegacyTrialModelRef(provider, pinnedModelParts(entry.modelOverride).model)
      : undefined;
  if (trial) {
    entry.providerOverride = trial.provider;
  }
  return entry;
}

/** The stores with every chat's pins redirected, for a check that only counts. */
export function withSessionsAsRead(stores: RetargetStores): RetargetStores {
  const { storedAccounts } = stores;
  if (!storedAccounts) {
    return stores;
  }
  return {
    ...stores,
    sessions: function* () {
      const accounts = storedAccounts();
      // An account store that can't be read answers none: no move is followed then, so no chat goes unlisted.
      if (accounts.size === 0) {
        yield* stores.sessions();
        return;
      }
      for (const row of stores.sessions()) {
        yield { ...row, entry: sessionEntryAsRead(row.entry, accounts) };
      }
    },
  };
}
