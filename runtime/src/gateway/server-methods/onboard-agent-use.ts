import { resolveAgentName } from "../../agents/agent-name.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { accountAgentUse } from "../../agents/auth-profiles/agent-use.js";
import type { OnboardStatus } from "../../agents/auth-profiles/onboard-status.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { ACCOUNT_USE_BY_UPGRADE } from "../../canon/account-use.js";
import { AGENT_USE_BY_OPERATOR, type AgentUseState } from "../../canon/agent-use.js";
import { HARNESS_IDS } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { readHarnessPoolList } from "../harness-pool/list-store.js";

/**
 * Each Accounts row a coding harness can use, with its "Let my agents use it" switch (A-1127-11, canon `agent-use.ts`):
 * whether agents may use it, the default, who set it and when, and the note the catalogue (or the canon's table) gives.
 *
 * Only a row the switch is enforced on carries it: a sign-in in some harness's list (`harness-pool/list.ts`), which is
 * where the pool and the delivering door read it. An account only Arc's own routing uses has none, since nothing there
 * would honour it.
 *
 * Who set it is named, never shown as stored: an agent's setting is kept as its session key and its why
 * (`agent-use-confirm.ts`), and the row says only the agent's name (`setterName`).
 */

export type OnboardAgentUseDeps = {
  store: () => AuthProfileStore;
  /** Every account in any harness's list. */
  harnessAccounts: (store: AuthProfileStore) => ReadonlySet<string>;
  /** An agent's name, else its id (`agents/agent-name.ts`). */
  agentName: (agentId: string) => string;
};

/**
 * Who set a switch, as the row names them: undefined for the operator (the row says "you") and for the upgrade (the
 * row says "set by the upgrade"; no agent set it), else the name of the agent whose session key the setting starts
 * with, or its id when it has none. The key and the why after it are never shown.
 */
export function agentUseSetterName(by: string, agentName: (agentId: string) => string): string | undefined {
  if (by === AGENT_USE_BY_OPERATOR || by === ACCOUNT_USE_BY_UPGRADE) {
    return undefined;
  }
  // Stored as "<session key>: <why>"; a session key holds no space, so the first ": " ends it.
  const cut = by.indexOf(": ");
  const sessionKey = cut > 0 ? by.slice(0, cut) : by;
  return agentName(resolveAgentIdFromSessionKey(sessionKey));
}

function accountsInAnyHarnessList(store: AuthProfileStore, cfg: PlayerOneConfig | undefined): Set<string> {
  const ids = new Set<string>();
  for (const harness of HARNESS_IDS) {
    try {
      // Whatever pool holds it: a sign-in another pool (a project's) serves to the harness is still one the pool
      // checks the switch on (`pool.ts`), so its row keeps the switch.
      for (const account of readHarnessPoolList({ harness, store, ...(cfg ? { cfg } : {}), anyPool: true })) {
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
    agentName: (agentId) => resolveAgentName(cfg ?? {}, agentId),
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
      if (!agentUse) {
        return row;
      }
      const setterName = agentUse.setting ? agentUseSetterName(agentUse.setting.by, deps.agentName) : undefined;
      return { ...row, agentUse: setterName ? { ...agentUse, setterName } : agentUse };
    }),
  };
}
