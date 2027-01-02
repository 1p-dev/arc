/**
 * A harness's key on a route that translates its request (chat completions, the Responses route for a provider with no
 * forward of its own, `/proxy/anthropic-any`) is served from its harness's own list too (`list.ts`): the session's
 * pinned or placed account (`pool.walkOptions.preferredProfile` / `restrictTo`) when the list holds one, else the
 * account the model's resolution found when the list holds it, else the list's first that can serve, as the walk
 * chooses (`protocol-proxy-account-walk.ts`), and never one from outside it (the environment's key or an account
 * excluded by the "Let my agents use it" switch included). Any other key is served as it resolved.
 *
 * The winning `HarnessPool` is handed back via `onPool` so the route records the serving account (`pool.served`) once
 * the provider answers, keeping the session/conversation pin aligned with the forwarding routes (`T-cfaebc89adb2`).
 *
 * These routes make one attempt, with no walk on to the next account; the forwarding routes are where a harness's pool
 * walks, rests and waits. What this adds is the boundary: a key that bills and is not in the list, with the operator's
 * yes, never serves a harness here either. And a session on a routing profile falls along it here: when no account in
 * its list can serve the asked model's provider now (every one resting at a limit, or none listed), the request is
 * served on the profile's next model whose provider one can (`chain`, `served-models.ts`), logged
 * `evt=harness-profile-fallover`; never with `wait`, which keeps the session on its account until its reset, nor in a
 * chat whose model was named with an account or set to another than it started on, which stays on that model. A session
 * on a routing entry that names an account moves only when that account is at its limit, and the chat says so
 * (`entry-account.ts`). The next
 * model's account is walked with that model, so a sign-in goes only where it may (`sign-in-destination.ts`). A translated request is converted anyway, so another model's provider can take it;
 * the forwarding routes send the harness's own body and do not move models. A call that meets the limit itself still
 * fails that one request, since nothing is resent once it has been tried.
 *
 * A model that waits for the operator's yes (`model-yes.ts`) is asked about when the session reaches it, asked for or
 * along its profile, and the profile's next model that needs none serves meanwhile, one of the same provider included. An
 * entry that names the waiting account stops there: no later entry's account pays in its place.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { credentialExtensionState } from "../../agents/auth-profiles/extension-ready.js";
import { isVirtualConnectionUnreachable } from "../../agents/auth-profiles/order.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { prepareProviderDispatch } from "../../agents/providers/provider-dispatch-prepare.js";
import { switchedOffRouterOf } from "../../agents/providers/switched-off.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createAccountWalk } from "../protocol-proxy-account-walk.js";
import { carriesNonApiKeyCredential } from "../protocol-proxy-carried-credentials.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import type { ProtocolProxyModel } from "../protocol-proxy-inference.js";
import { priceProtocolProxyModel } from "../protocol-proxy-pricing.js";
import { refuseSwitchedOffProvider } from "../protocol-proxy-provider-off.js";
import { poolLimitAnswer } from "./answer.js";
import { type HarnessCaller, resolveHarnessCaller } from "./caller.js";
import type { HarnessRequestView } from "./conversation.js";
import type { EffectiveHarnessPoolResult } from "./effective-pool.js";
import { accountAtLimit, entryProblemOf, NamedEntryStop, namedEntryStop } from "./entry-account.js";
import { ModelWaitsForYesError } from "./model-yes.js";
import { type EndpointWire, noAccountStatus, stopForReader } from "./no-account-why.js";
import { accountsStandingFor, noneInKeysPool, noneServesAnswer } from "./none-serves.js";
import { keepsOneAccount, onlyAccountLimit, onlyAccountStop } from "./one-account.js";
import { openHarnessPool, type HarnessPool } from "./pool.js";
import { namedEntryOfModel, profileOrderOfKey } from "./session-serving.js";
import { LeftAccountStop } from "./yes-elsewhere.js";

const log = createSubsystemLogger("gateway/harness-pool");

/** The accounts a pool reads, or the install's own when it holds none. */
function storeOf(pool: HarnessPool): AuthProfileStore {
  return pool.store ?? ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
}

export async function servedFromHarnessList(params: {
  resolved: ProtocolProxyModel;
  apiKeyId: string | undefined;
  cfg?: PlayerOneConfig;
  /** The resolved harness caller, when the route has already read it. */
  caller?: HarnessCaller;
  /** What pays for the chat, as the endpoint's first check read it (`api-key-policy.ts`). */
  effectivePool?: EffectiveHarnessPoolResult;
  /** The wire the request came in on, for the status of a stop for want of an account; a 503 when left out. */
  wire?: EndpointWire;
  /** The request's headers and parsed body, where its harness names its own conversation (`conversation.ts`). */
  request?: HarnessRequestView;
  /** The pool already opened for the resolved model's provider, when the route has one. */
  pool?: HarnessPool;
  /** Receives the pool that chose the serving account (including after `nextInProfile`), so the route calls `served`. */
  onPool?: (pool: HarnessPool) => void;
  /** Resolves another `provider/model` of the session's profile, to fall along it; absent: no move. */
  resolveModel?: (ref: string) => Promise<ProtocolProxyModel>;
  /** Opens the key's pool for a provider; the harness pool by default. */
  openPool?: (provider: string, modelId?: string, only?: { asksOnly: true }) => HarnessPool;
  /** The model is tried in place of the asked one: that it can't serve either sets no session waiting. */
  inPlaceOfAnother?: true;
}): Promise<ProtocolProxyModel> {
  const { resolved, cfg } = params;
  // One tried in place of another tells its caller by its kind of stop: only the request's own is put in words.
  const said = (error: unknown, of: Pick<HarnessPool, "caller" | "noAccountWhy">): unknown =>
    error instanceof ProtocolRequestError && !params.inPlaceOfAnother
      ? stopForReader({ error, pool: of, ...(cfg ? { cfg } : {}) })
      : error;
  /** A step taken with no pool open yet, its stop in the reader's words. */
  const beforePool = <T>(step: () => T): T => {
    try {
      return step();
    } catch (error) {
      const caller = params.caller ?? (params.pool ? params.pool.caller : resolveHarnessCaller(params.apiKeyId));
      throw said(error, { caller });
    }
  };
  // Every key, before anything is opened: with its provider switched off it is refused and never moves along a profile.
  beforePool(() => refuseSwitchedOffProvider({ provider: resolved.model.provider, modelId: resolved.model.id }));
  const open =
    params.openPool ??
    ((provider: string, modelId?: string, only?: { asksOnly: true }) =>
      openHarnessPool({
        ...only,
        apiKeyId: params.apiKeyId,
        provider,
        ...(modelId ? { modelId } : {}),
        cfg,
        ...(params.caller ? { caller: params.caller } : {}),
        ...(params.effectivePool ? { effectivePool: params.effectivePool } : {}),
        ...(params.request ? { request: params.request } : {}),
      }));
  const pool = params.pool ?? beforePool(() => open(resolved.model.provider, resolved.model.id));
  const listed = pool.walkOptions.listed;
  const hasBoundPool = Boolean(pool.walkOptions.poolId?.trim());
  const account = resolved.profileId;
  if (!listed && !hasBoundPool) {
    if (account !== undefined) {
      // No walk follows for such a key: the account its model resolved to is the only one it has.
      refuseSwitchedOffProvider({
        provider: resolved.model.provider,
        modelId: resolved.model.id,
        accounts: { store: storeOf(pool), ids: [account] },
      });
    }
    return resolved;
  }
  const pinned = pool.walkOptions.restrictTo ?? pool.walkOptions.preferredProfile;
  // Never bypass the account walk when a bound Account Pool is active (including when placement produced no pin):
  // `createAccountWalk` enforces pool membership, `disabledKinds.chat`, pool order, and fail-closed missing pools.
  if (
    !hasBoundPool &&
    !pinned &&
    !pool.walkOptions.holdTo &&
    account !== undefined &&
    listed?.includes(account) &&
    // The lookup can find an account that is turned off, as the last one left: the walk passes over it.
    !isOperatorDisableActive(storeOf(pool).operatorDisabled?.[account], Date.now()) &&
    switchedOffRouterOf(storeOf(pool), account) === undefined
  ) {
    params.onPool?.(pool);
    return resolved;
  }
  const walk = createAccountWalk({
    provider: resolved.model.provider,
    // The account the list chooses is sent with this row: a sign-in only where it may (sign-in-destination.ts).
    model: resolved.model,
    modelId: resolved.model.id,
    ...(cfg ? { cfg } : {}),
    ...(pool.store ? { store: pool.store } : {}),
    ...pool.walkOptions,
    apiKeyOnly: !carriesNonApiKeyCredential(resolved.model, cfg),
  });
  const served = await walk.next();
  if (!served?.profileId) {
    const waits = await pool.modelWaits?.(true);
    // The next model's account would pay with no word of the one the chat left. That holds too while the accounts left
    // wait for a yes: the request stops here, with what was said of asking.
    if (pool.leftAccountStop) {
      throw said(new LeftAccountStop(waits ?? pool.leftAccountStop), pool);
    }
    const stop = namedEntryStop(pool, resolved.model.id, { routerUnreachable: walk.routerUnreachable?.() === true });
    // With `wait` the session stays on its own account and waits for its reset: it never moves along the profile.
    const moves =
      !stop &&
      params.resolveModel !== undefined &&
      pool.onLimit !== "wait" &&
      !pool.walkOptions.restrictTo &&
      !pool.keepsModel &&
      !pool.caller?.named;
    const next: NextInProfile =
      moves && params.resolveModel
        ? await nextInProfile(params, params.resolveModel, pool, open, waits !== undefined).catch((error: unknown) => {
            throw said(error, pool);
          })
        : {};
    if (next.served) {
      return next.served;
    }
    const asked = waits ?? next.waits;
    if (asked) {
      throw said(new ModelWaitsForYesError(asked), pool);
    }
    if (stop && !pool.keptForPick) {
      throw said(stop, pool);
    }
    if (pool.onlyAccount && !pool.keptForPick) {
      const { provider, id: modelId } = resolved.model;
      const now = Date.now();
      const { onlyAccount, store } = pool;
      // A rest after a failure, or on a refused sign-in, is no limit: it has no reset to wait for.
      const limit =
        store && accountAtLimit(store, onlyAccount, modelId, now)
          ? onlyAccountLimit({ pool, provider, modelId, ...(cfg ? { cfg } : {}), now })
          : undefined;
      if (!limit) {
        throw said(
          new ProtocolRequestError(
            503,
            onlyAccountStop(provider, pool.caller?.harness, onlyAccountMayPass(pool, onlyAccount, modelId, now)),
          ),
          pool,
        );
      }
      if (!params.inPlaceOfAnother) {
        await pool.announce(limit, now);
      }
      const answer = poolLimitAnswer(limit, now);
      throw new ProtocolRequestError(answer.status, answer.message, answer.retryAfterSeconds);
    }
    const { model } = resolved;
    const mayPass = () =>
      walk.routerUnreachable?.() === true || accountsStandingFor({ pool, model, ...(cfg ? { cfg } : {}) }) !== "none";
    throw said(
      new ProtocolRequestError(
        pool.caller?.harness && params.wire ? noAccountStatus(params.wire, mayPass()) : 503,
        pool.caller ? noneServesAnswer(model, pool, cfg) : (pool.chatOffNotice ?? noneInKeysPool(model.provider)),
      ),
      pool,
    );
  }
  const targetProvider = normalizeProviderId(served.provider ?? resolved.model.provider);
  const effectiveModel =
    served.profileId !== resolved.profileId || targetProvider !== normalizeProviderId(resolved.model.provider)
      ? priceProtocolProxyModel(
          resolved.model,
          served.profileId,
          { agentDir: walk.agentDir, loadStore: () => walk.store },
          resolved.unpricedCost,
        )
      : resolved.model;
  // What the provider needs read for the account the list chose, as resolution read it for the one it found (GitHub
  // Copilot: that account's API host; re-review of lane O, E).
  try {
    await prepareProviderDispatch({
      provider: targetProvider,
      apiKey: served.apiKey, // secret-scan-ok -- the walk's credential, read for its host, never logged
      profileId: served.profileId,
      agentDir: resolvePlayerOneCodingAgentDir(),
    });
  } catch {
    throw said(
      new ProtocolRequestError(
        503,
        pool.caller
          ? `The ${targetProvider} account this harness's list chose was refused by the provider. Connect it again on Admin, Accounts & Pools.`
          : `The ${targetProvider} account in this API key's bound pool was refused by the provider. Connect it again on Admin, Accounts & Pools.`,
      ),
      pool,
    );
  }
  params.onPool?.(pool);
  return {
    ...resolved,
    id: resolved.id,
    model: effectiveModel,
    apiKey: served.apiKey, // secret-scan-ok -- the walk's credential going into the call, never logged
    profileId: served.profileId,
  };
}

/** Whether what keeps the chat's one account from serving can be over in a moment: its own rest, or its own router. */
function onlyAccountMayPass(pool: HarnessPool, profileId: string, modelId: string, now: number): boolean {
  const { store } = pool;
  const listed = pool.walkOptions.listed ?? [];
  // Switched off or out of the pool, time brings it back no sooner, whatever else holds for it.
  if (!store || !listed.includes(profileId) || isOperatorDisableActive(store.operatorDisabled?.[profileId], now)) {
    return false;
  }
  const account = store.profiles[profileId];
  // Its router's extension is gone, and stays gone until someone installs it. One that can't be read now may be back.
  if (isVirtualAccountCredential(account) && credentialExtensionState(account) === "not_installed") {
    return false;
  }
  const { turnContext } = pool.walkOptions;
  return (
    entryProblemOf({ store, profileId, listed, modelId, ...(turnContext ? { turnContext } : {}), now }).mayPass ===
      true || isVirtualConnectionUnreachable(store, profileId, now).unreachable
  );
}

/** `waits`: with none to serve, what was said of the first later model that waits for the operator's yes. */
type NextInProfile = { served?: ProtocolProxyModel; waits?: string };

/**
 * The profile's next model after the asked one that can serve now: of another provider, on an account its entry names, or,
 * when the asked one only waits for the operator's yes, of the same provider.
 */
async function nextInProfile(
  params: {
    resolved: ProtocolProxyModel;
    apiKeyId: string | undefined;
    cfg?: PlayerOneConfig;
    caller?: HarnessCaller;
    effectivePool?: EffectiveHarnessPoolResult;
    request?: HarnessRequestView;
    onPool?: (pool: HarnessPool) => void;
    openPool?: (provider: string, modelId?: string, only?: { asksOnly: true }) => HarnessPool;
  },
  resolveModel: (ref: string) => Promise<ProtocolProxyModel>,
  left: HarnessPool,
  open: (provider: string, modelId?: string, only?: { asksOnly: true }) => HarnessPool,
  askedWaits: boolean,
): Promise<NextInProfile> {
  let waits: string | undefined;
  const chain = profileOrderOfKey(params.apiKeyId, params.caller?.setModel);
  const asked = `${params.resolved.model.provider}/${params.resolved.model.id}`;
  const from = chain.indexOf(asked);
  for (const ref of chain.slice(from + 1)) {
    const slash = ref.indexOf("/");
    const provider = ref.slice(0, slash);
    const named = namedEntryOfModel(params.apiKeyId, ref);
    // The same provider's accounts were just asked, but for one the next entry names. A limit moves no session to it
    // where the provider allows no move between accounts. One that waits for a yes says nothing of its provider's others.
    if (provider === params.resolved.model.provider && (named ? keepsOneAccount(provider) : !askedWaits)) {
      continue;
    }
    try {
      const candidate = await resolveModel(ref);
      // No further move from here: one step along the profile per request, each its own walk of the list.
      const served = await servedFromHarnessList({
        resolved: candidate,
        inPlaceOfAnother: true,
        apiKeyId: params.apiKeyId,
        ...(params.cfg ? { cfg: params.cfg } : {}),
        ...(params.caller ? { caller: params.caller } : {}),
        ...(params.effectivePool ? { effectivePool: params.effectivePool } : {}),
        ...(params.request ? { request: params.request } : {}),
        onPool: (pool) =>
          params.onPool?.(
            left.namedEntry
              ? {
                  ...pool,
                  served: async (profileId) => {
                    left.movedToModel?.(profileId, ref);
                    await pool.served(profileId);
                  },
                }
              : pool,
          ),
        ...(params.openPool ? { openPool: params.openPool } : {}),
      });
      log.info(`evt=harness-profile-fallover key=${params.apiKeyId ?? ""} from=${asked} to=${ref}`);
      return { served };
    } catch (error) {
      if (error instanceof NamedEntryStop || error instanceof LeftAccountStop) {
        throw error;
      }
      const waiting = error instanceof ModelWaitsForYesError ? error : undefined;
      // Its model waits for a yes or could not be read, or its account was refused: only a limit moves on past a named
      // account.
      if (named) {
        const next = open(provider, ref.slice(slash + 1), { asksOnly: true });
        if (!next.entryAtLimit?.()) {
          throw waiting ?? new NamedEntryStop(named, next.entryProblem?.());
        }
      }
      // That model's provider cannot serve it either: the next one is tried.
      waits ??= waiting?.message;
    }
  }
  return waits ? { waits } : {};
}
