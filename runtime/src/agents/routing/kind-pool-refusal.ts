import { accountUseOf, ROUTING_KIND_LABELS, type RoutingKind } from "../../canon/routing-kinds.js";
import { servedKindsOfStoredProfile } from "../auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { describePoolsUnreadable } from "../providers/provider-access-message.js";
import { effectiveTurnUseContext, refusalMayNameAccounts, type TurnContextInput } from "../turn-use-scope.js";
import { isRoutingStoreAvailable } from "./pool-fence-seen.js";
import { type AccountPool, isHardPoolFenceId, readAccountPool, UNREADABLE_ACCOUNT_POOL_ID } from "./pools-store.js";

/**
 * Why the account pool a chat pays from lets no account serve a kind of job, as the sentence a job says when its list
 * has nothing left to try. The rows say each provider's own reason; this is the reason they share.
 */

/** Whether the turn's account pools can't be read, so none of its stored accounts may serve. */
export function turnPoolsUnreadable(turnContext?: TurnContextInput): boolean {
  const { poolId } = effectiveTurnUseContext(turnContext);
  if (!poolId || !isHardPoolFenceId(poolId)) {
    return false;
  }
  if (poolId === UNREADABLE_ACCOUNT_POOL_ID) {
    return true;
  }
  try {
    readAccountPool(poolId);
    return false;
  } catch {
    return true;
  }
}

/**
 * Whether the seam's `reason` keeps out a provider the platform supplies (Player One Voice). It holds no operator
 * account and every pool includes it, so only a pool that has its use switched off or no longer exists refuses it, or
 * pools that can't be read.
 */
export function poolRefusesPlatformProvider(reason: string | undefined, turnContext?: TurnContextInput): boolean {
  return reason === "not-in-pool" || (reason === "unavailable" && turnPoolsUnreadable(turnContext));
}

/**
 * The sentence when the turn's pools can't be read, or its pool has `kind` switched off, with how to fix it; an outsider
 * reads nothing of the pools, and a sandboxed session never a pool's name (`refusalMayNameAccounts`). Undefined with no
 * chat, and when the pool leaves the choice to its accounts.
 */
export function describeKindPoolRefusal(kind: RoutingKind, turnContext?: TurnContextInput): string | undefined {
  const { poolId, outside } = effectiveTurnUseContext(turnContext);
  if (!poolId) {
    return undefined;
  }
  if (poolId === UNREADABLE_ACCOUNT_POOL_ID) {
    return describePoolsUnreadable({ outside });
  }
  let pool: AccountPool | undefined;
  try {
    pool = readAccountPool(poolId);
  } catch {
    return isHardPoolFenceId(poolId) ? describePoolsUnreadable({ outside }) : undefined;
  }
  if (pool?.disabledKinds?.[kind] !== true) {
    return undefined;
  }
  return !refusalMayNameAccounts(turnContext)
    ? "This isn't used in this chat's account pool."
    : `${ROUTING_KIND_LABELS[kind]} is switched off in this chat's account pool, ${pool.name}. Switch it on for that pool on the Accounts page (Admin → Accounts & Pools), or pick another pool for this chat.`;
}

/**
 * `describeKindPoolRefusal`, and also why a named pool that can be read serves no `kind`: it is gone, or none of its
 * accounts is for that use while the installation has one that is. Undefined when the pool is not the reason: with no
 * chat, on Default Pool, or when the pool holds an account for the use (its rows then say why it can't serve).
 */
export function describeKindPoolLack(
  kind: RoutingKind,
  params: { agentDir?: string; turnContext?: TurnContextInput } = {},
): string | undefined {
  const refusal = describeKindPoolRefusal(kind, params.turnContext);
  const { poolId, outside } = effectiveTurnUseContext(params.turnContext);
  if (refusal || !poolId || !isHardPoolFenceId(poolId)) {
    return refusal;
  }
  const pool = readAccountPool(poolId);
  if (!pool) {
    return !isRoutingStoreAvailable()
      ? describePoolsUnreadable({ outside })
      : outside
        ? "This isn't used in this chat's account pool."
        : "This chat's account pool no longer exists. Pick another pool for this chat.";
  }
  let store: AuthProfileStore;
  try {
    store = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
  } catch {
    return undefined;
  }
  const use = accountUseOf(kind);
  const serving = Object.keys(store.profiles ?? {}).filter((id) => servedKindsOfStoredProfile(store, id).includes(use));
  if (serving.length === 0 || serving.some((id) => pool.accountOrder.includes(id))) {
    return undefined;
  }
  const label = ROUTING_KIND_LABELS[kind];
  return !refusalMayNameAccounts(params.turnContext)
    ? "This isn't used in this chat's account pool."
    : `This chat's account pool, ${pool.name}, has no account for ${label.charAt(0).toLowerCase()}${label.slice(1)}. Add one to ${pool.name} on the Accounts page (Admin → Accounts & Pools), or pick another pool for this chat.`;
}

/**
 * Whether the named pool of the chat is why nothing serves `kind`: a tool for it is still offered then, so a call says
 * why and how to fix it. On Default Pool and with no chat a tool nothing serves is left out, as before.
 */
export function namedPoolKeepsKindOut(kind: RoutingKind, agentDir?: string): boolean {
  return (
    isHardPoolFenceId(effectiveTurnUseContext(undefined).poolId) &&
    describeKindPoolLack(kind, agentDir ? { agentDir } : {}) !== undefined
  );
}
