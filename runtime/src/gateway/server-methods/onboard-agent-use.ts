import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { accountAgentUse } from "../../agents/auth-profiles/agent-use.js";
import type { OnboardStatus } from "../../agents/auth-profiles/onboard-status.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { AgentUseState } from "../../canon/agent-use.js";
import { HARNESS_IDS } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { readHarnessPoolList } from "../harness-pool/list-store.js";

/**
 * Each Accounts row a coding harness can use, with its "Let my agents use it" switch (A-1127-11, canon `agent-use.ts`):
 * whether agents may use it, the default, who set it and when, and the note the catalogue (or the canon's table) gives.
 *
 * Only a row the switch is enforced on carries it: a sign-in in some harness's list (`harness-pool/list.ts`), which is
 * where the pool and the delivering door read it. An account only Arc's own routing uses has none, since nothing there
 * would honour it.
 */

export type OnboardAgentUseDeps = {
  store: () => AuthProfileStore;
  /** Every account in any harness's list. */
  harnessAccounts: (store: AuthProfileStore) => ReadonlySet<string>;
};

function accountsInAnyHarnessList(store: AuthProfileStore, cfg: PlayerOneConfig | undefined): Set<string> {
  const ids = new Set<string>();
  for (const harness of HARNESS_IDS) {
    try {
      for (const account of readHarnessPoolList({ harness, store, ...(cfg ? { cfg } : {}) })) {
        ids.add(account.profileId);
      }
    } catch {
      // A list that cannot be read shows no switch for its accounts: the pool reads it again at every request.
    }
  }
  return ids;
}

export function defaultOnboardAgentUseDeps(cfg?: PlayerOneConfig): OnboardAgentUseDeps {
  return {
    store: () => ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()),
    harnessAccounts: (store) => accountsInAnyHarnessList(store, cfg),
  };
}

export function withAgentUse(status: OnboardStatus, deps: OnboardAgentUseDeps = defaultOnboardAgentUseDeps()) {
  let store: AuthProfileStore;
  let listed: ReadonlySet<string>;
  try {
    store = deps.store();
    listed = deps.harnessAccounts(store);
  } catch {
    return status;
  }
  if (listed.size === 0) {
    return status;
  }
  return {
    ...status,
    providers: status.providers.map((row) => {
      if (row.source !== "profile" || !listed.has(row.id)) {
        return row;
      }
      const agentUse: AgentUseState | undefined = accountAgentUse(store, row.id);
      return agentUse ? { ...row, agentUse } : row;
    }),
  };
}
