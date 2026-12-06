import { resolveAgentName } from "../../agents/agent-name.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { accountUse } from "../../agents/auth-profiles/account-use.js";
import type { OnboardAccountUses, OnboardStatus } from "../../agents/auth-profiles/onboard-status.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { AccountUseSwitch, AccountUseState } from "../../canon/account-use.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { agentUseSetterName } from "./onboard-agent-use.js";

/**
 * Each Accounts row's use switches (canon `account-use.ts`, Use in Arc, T-1206): "Use in Arc", "Unattended work" and
 * "Other people's use" on every account that carries them, and "Let my agents use it" where `withAgentUse` put it on
 * the row (a sign-in some harness's list holds). Who set a switch is named as `onboard-agent-use.ts` names it, never its
 * session key or its why.
 */

export type OnboardAccountUseDeps = {
  store: () => AuthProfileStore;
  agentName: (agentId: string) => string;
};

export function defaultOnboardAccountUseDeps(cfg?: PlayerOneConfig): OnboardAccountUseDeps {
  return {
    store: () => ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()),
    agentName: (agentId) => resolveAgentName(cfg ?? {}, agentId),
  };
}

const ROW_KINDS = ["arc", "unattended", "others"] as const satisfies readonly AccountUseSwitch[];

function named(state: AccountUseState, agentName: (agentId: string) => string) {
  const setterName = state.setting ? agentUseSetterName(state.setting.by, agentName) : undefined;
  return setterName ? { ...state, setterName } : state;
}

export function withAccountUses(
  status: OnboardStatus,
  deps: OnboardAccountUseDeps = defaultOnboardAccountUseDeps(),
): OnboardStatus {
  let store: AuthProfileStore;
  try {
    store = deps.store();
  } catch {
    return status;
  }
  return {
    ...status,
    providers: status.providers.map((row) => {
      if (row.source !== "profile" || !store.profiles[row.id]) {
        return row;
      }
      const uses: OnboardAccountUses = {};
      for (const kind of ROW_KINDS) {
        const state = accountUse(store, row.id, kind);
        if (state) {
          uses[kind] = named(state, deps.agentName);
        }
      }
      if (row.agentUse) {
        uses.agents = row.agentUse;
      }
      return Object.keys(uses).length > 0 ? { ...row, uses } : row;
    }),
  };
}
