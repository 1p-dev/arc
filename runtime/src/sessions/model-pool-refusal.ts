/**
 * May a chat be switched to this model, given the account pool it pays from?
 *
 * A pick the pool can't run used to be written and announced ("Model set to ..."), and the next turn then answered on
 * another model. So a pick is asked first what the next turn would do with it, by the turn's own code on a copy of the
 * chat's row: `reconcileSessionModelPinDetailed` (would the turn move the chat off it?), then the pool's account order
 * (would the turn pass over it?), as `auto-reply/reply/model-selection.ts` and `commands/agent.ts` ask it.
 *
 * It decides only whether the pick is written. Accounts that are cooling down don't refuse it: the turn keeps such a
 * pick and waits. A pool or account store that can't be read doesn't either: the turn stops with its own reason.
 */

import { accountUseSubject, storedPinOrderUse } from "../agents/auth-profiles/account-use-refusal.js";
import { pinnedAccountExtensionNotConfirmedInstalled } from "../agents/auth-profiles/extension-ready.js";
import { isOverrideInActivePool, namedAccountOff } from "../agents/auth-profiles/named-account-off.js";
import { resolveAuthProfileOrder } from "../agents/auth-profiles/order.js";
import { parsePinnedModelOverride } from "../agents/auth-profiles/payer-affinity.js";
import { pickedAccountOffAlone } from "../agents/auth-profiles/picked-account-hold.js";
import { getAuthStoreLoadError } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { evaluateAvailability } from "../agents/availability/evaluate.js";
import { fixtureProviderPassesPoolFence } from "../agents/fixture-pool-fence.js";
import { keylessPickRunsInDefaultPool } from "../agents/keyless-pool-pick.js";
import {
  type ResolvedActivePool,
  resolveActivePoolForContext,
  sessionRowPoolInput,
} from "../agents/routing/active-pool.js";
import { isOperatorModelPin } from "../agents/routing/chosen-by.js";
import { isRoutingStoreAvailable } from "../agents/routing/pool-fence-seen.js";
import { isPoolListFenced, UNREADABLE_ACCOUNT_POOL_ID } from "../agents/routing/pools-store.js";
import { sessionSandboxedOrUnknown } from "../agents/sandbox/runtime-status.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { readSessionProjectId } from "../projects/pool-read.js";
import { applyModelOverrideToSessionEntry } from "./model-overrides.js";
import { reconcileSessionModelPinDetailed } from "./reconcile-model-pin.js";
import { isAcpSessionKey } from "./session-key-utils.js";

export type ModelPoolRefusal = {
  kind: "MODEL_NOT_IN_POOL";
  /** Provider-qualified model id. */
  candidate: string;
  /**
   * The reason and what to do. It can name the pool and an account: `modelPoolRefusalForOthers` is for anyone else, and
   * for a sandboxed chat, whose agent reads this.
   */
  message: string;
  /** The operator's sentence, when `message` leaves the pool and the account out. */
  operatorMessage?: string;
};

/** The pool a chat's next turn pays from, read as the turn reads it, without the marks a paying turn writes. */
export function resolvePoolOfSessionRow(params: {
  entry: SessionEntry | undefined;
  sessionKey: string;
  agentId: string;
  /** The project the chat is about to be filed in, when its row doesn't say so yet. */
  projectId?: string;
}): ResolvedActivePool {
  const projectId = params.projectId ?? readSessionProjectId(params.sessionKey);
  return resolveActivePoolForContext({
    ...sessionRowPoolInput(params.entry),
    agentId: params.agentId,
    ...(projectId ? { projectId } : {}),
  });
}

export function resolveModelPoolRefusal(params: {
  cfg: PlayerOneConfig;
  /** The chat's row as it is before the pick. Never changed here. */
  entry: SessionEntry;
  sessionKey: string;
  store: AuthProfileStore | undefined;
  pool: ResolvedActivePool;
  pick: { provider: string; model: string; profileId?: string; initiatedBy?: "agent" };
  /**
   * The model a chat starts with (a chat being made, a helper's configured default), not a pick in a running chat.
   * Refusing it hands the chat to its route, whose provider may be another, so it stays while the turn would only move
   * it to another model of its own provider.
   */
  startsChat?: boolean;
}): ModelPoolRefusal | undefined {
  const { cfg, store, pool, pick } = params;
  if (
    !store ||
    getAuthStoreLoadError() ||
    // With no account stored at all, no other account could answer in its place.
    Object.keys(store.profiles).length === 0 ||
    // A harness chat's model is checked against its harness's own list.
    params.entry.acp ||
    isAcpSessionKey(params.sessionKey) ||
    pool.storeUnavailableFenced ||
    pool.poolId === UNREADABLE_ACCOUNT_POOL_ID ||
    !isRoutingStoreAvailable()
  ) {
    return undefined;
  }
  const candidate = `${pick.provider}/${pick.model}`;
  const poolId = pool.source === "default" && !pool.pool ? undefined : pool.poolId;
  const picked = structuredClone(params.entry);
  applyModelOverrideToSessionEntry({
    entry: picked,
    selection: { provider: pick.provider, model: pick.model },
    ...(pick.profileId ? { profileOverride: pick.profileId } : {}),
    ...(pick.initiatedBy ? { initiatedBy: pick.initiatedBy } : {}),
  });
  const next = reconcileSessionModelPinDetailed({
    entry: picked,
    cfg,
    sessionKey: params.sessionKey,
    persistRepin: false,
    ...(poolId ? { poolId } : {}),
    resolvedPool: { poolId: pool.poolId, source: pool.source },
    deps: { evaluateDeps: { store } },
  });
  if (next.repinned) {
    if (params.startsChat && next.repinNotice && sameProvider(next.repinNotice.oldModel, next.repinNotice.newModel)) {
      return undefined;
    }
    return refusal({ cfg, sessionKey: params.sessionKey, candidate, reason: next.repinNotice?.reason });
  }
  // A superseded model has moved to its successor by now, as it has on the turn.
  const provider = picked.providerOverride ?? pick.provider;
  const model = picked.modelOverride ? parsePinnedModelOverride(picked.modelOverride).model : pick.model;
  const passedOver = poolPassesOver({ cfg, store, entry: picked, provider, model, poolId });
  if (!passedOver) {
    return undefined;
  }
  if (passedOver.why) {
    return refusal({ cfg, sessionKey: params.sessionKey, candidate, reason: passedOver.why });
  }
  const verdict = evaluateAvailability(
    {
      kind: "chat",
      modelRef: { provider, model },
      ...(pick.profileId ? { profileId: pick.profileId } : {}),
      ...(poolId ? { poolId } : {}),
      caller: pick.initiatedBy ?? "operator",
    },
    { store },
  );
  return refusal({
    cfg,
    sessionKey: params.sessionKey,
    candidate,
    reason: verdict.reason === "ready" ? undefined : verdict.explanation,
  });
}

/**
 * The turn's own question about a stored pick: does the pool's list leave it no account at all? `why` is the picked
 * account's own reason, when that is what leaves it none.
 */
function poolPassesOver(params: {
  cfg: PlayerOneConfig;
  store: AuthProfileStore;
  entry: SessionEntry;
  provider: string;
  model: string;
  poolId: string | undefined;
}): { why?: string } | undefined {
  const { cfg, store, entry, provider, model, poolId } = params;
  if (!isPoolListFenced(poolId) || fixtureProviderPassesPoolFence(provider, cfg)) {
    return undefined;
  }
  const notReady = pinnedAccountExtensionNotConfirmedInstalled(entry, store);
  if (notReady && isOverrideInActivePool(notReady.profileId, poolId)) {
    // Its extension is missing, or the extension list can't be read: the turn decides about this account itself.
    // Refused here, the pick would be gone and the route's account would pay.
    return undefined;
  }
  const turn = { cfg, provider, modelId: model, ...(poolId ? { poolId } : {}) };
  const pickAlone = pickedAccountOffAlone(entry, store, turn);
  if (pickAlone) {
    const off = namedAccountOff({ store, profileId: pickAlone, ...turn });
    // One that is off can come back, so the pick is written, and the turn refuses it with the account's own reason. One
    // that doesn't offer the model could never answer it.
    return off?.code === "model_not_offered"
      ? { why: `${accountUseSubject(store, off.profileId)} doesn't offer this model` }
      : undefined;
  }
  if (keylessPickRunsInDefaultPool({ cfg, store, provider, model, poolId, pick: entry })) {
    return undefined;
  }
  const use = storedPinOrderUse(store, provider, isOperatorModelPin(entry));
  const order = resolveAuthProfileOrder({
    ...turn,
    store,
    routableFor: "chat",
    ...(use ? { use } : {}),
    ...(entry.authProfileOverride && entry.authProfileOverrideSource === "user"
      ? { named: [entry.authProfileOverride] }
      : {}),
  });
  return order.length === 0 ? {} : undefined;
}

/** Whether two `provider/model` refs name the same provider. */
function sameProvider(a: string, b: string): boolean {
  const providerOf = (ref: string) => ref.slice(0, ref.indexOf("/")).toLowerCase();
  return providerOf(a) === providerOf(b);
}

function refusal(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  candidate: string;
  reason: string | undefined;
}): ModelPoolRefusal {
  const { cfg, sessionKey, candidate } = params;
  const why = params.reason?.trim().replace(/[.\s]+$/u, "") || "this chat's account pool can't run it";
  const full = `Can't switch to \`${candidate}\`: ${why}. Pick another model or another account pool for this chat, or change the pool's accounts under Admin → Accounts & Pools.`;
  return {
    kind: "MODEL_NOT_IN_POOL",
    candidate,
    ...(sessionSandboxedOrUnknown({ cfg, sessionKey })
      ? { message: modelPoolRefusalForOthers(candidate), operatorMessage: full }
      : { message: full }),
  };
}

/** The same refusal for a chat where accounts are hidden: no pool, no account. */
export function modelPoolRefusalForOthers(candidate: string): string {
  return `Can't switch to \`${candidate}\`: this chat's accounts can't run it. Pick another model.`;
}
