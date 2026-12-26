/** Whether a harness chat may be set to the account a person names with its model. */

import { readHarnessAgentState } from "../../agents/agent-harness/execution-kind.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { readEffectiveHarnessListedAccounts, resolveHarnessScopeForSession } from "./effective-pool.js";
import { usableListedAccounts } from "./list.js";

/** Why not, or undefined when the account is one the chat's pool may use for the model's provider. */
export function namedAccountRefusal(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  agentId: string;
  harness: string;
  /** The model, as `provider/model`. */
  ref: string;
  account: string;
}): string | undefined {
  const { cfg, sessionKey, agentId, harness, account } = params;
  const provider = params.ref.slice(0, params.ref.indexOf("/"));
  try {
    const scope = resolveHarnessScopeForSession({ sessionKey, agentId });
    const store = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
    const listed = readEffectiveHarnessListedAccounts({
      harness,
      ...(readHarnessAgentState(agentId) === "ordinary" ? { poolHarness: "arc" } : {}),
      ...(scope ? { scope } : {}),
      store,
      cfg,
    }).filter((entry) => entry.profileId === account);
    return usableListedAccounts(listed, provider, store, [account]).length > 0
      ? undefined
      : `Nothing was changed: ${account} is not an account this chat's pool can use for ${provider} models.`;
  } catch {
    return "Nothing was changed: this chat's account pool cannot be read now. Try again in a moment.";
  }
}
