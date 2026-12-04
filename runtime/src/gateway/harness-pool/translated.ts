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
 * `evt=harness-profile-fallover`; never with `wait`, which keeps the session on its account until its reset. The next
 * model's account is walked with that model, so a sign-in goes only where it may (`sign-in-destination.ts`). A translated request is converted anyway, so another model's provider can take it;
 * the forwarding routes send the harness's own body and do not move models. A call that meets the limit itself still
 * fails that one request, since nothing is resent once it has been tried.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { prepareProviderDispatch } from "../../agents/providers/provider-dispatch-prepare.js";
import { isRouterDerivedProfile } from "../../agents/providers/router-management-view.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createAccountWalk } from "../protocol-proxy-account-walk.js";
import { carriesNonApiKeyCredential } from "../protocol-proxy-carried-credentials.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import type { ProtocolProxyModel } from "../protocol-proxy-inference.js";
import {
  createRouterProxyTargetCache,
  priceProtocolProxyModel,
  type RouterProxyTarget,
} from "../protocol-proxy-router-target.js";
import type { HarnessCaller } from "./caller.js";
import type { HarnessRequestView } from "./conversation.js";
import { openHarnessPool, type HarnessPool } from "./pool.js";
import { profiledSessionOfKey } from "./session-serving.js";

const log = createSubsystemLogger("gateway/harness-pool");

export async function servedFromHarnessList(params: {
  resolved: ProtocolProxyModel;
  apiKeyId: string | undefined;
  cfg?: PlayerOneConfig;
  /** The resolved harness caller, when the route has already read it. */
  caller?: HarnessCaller;
  /** The request's headers and parsed body, where its harness names its own conversation (`conversation.ts`). */
  request?: HarnessRequestView;
  /** The pool already opened for the resolved model's provider, when the route has one. */
  pool?: HarnessPool;
  /** Receives the pool that chose the serving account (including after `nextInProfile`), so the route calls `served`. */
  onPool?: (pool: HarnessPool) => void;
  /** Resolves another `provider/model` of the session's profile, to fall along it; absent: no move. */
  resolveModel?: (ref: string) => Promise<ProtocolProxyModel>;
  /** Opens the key's pool for a provider; the harness pool by default. */
  openPool?: (provider: string) => HarnessPool;
}): Promise<ProtocolProxyModel> {
  const { resolved, cfg } = params;
  const open =
    params.openPool ??
    ((provider: string) =>
      openHarnessPool({
        apiKeyId: params.apiKeyId,
        provider,
        cfg,
        ...(params.caller ? { caller: params.caller } : {}),
        ...(params.request ? { request: params.request } : {}),
      }));
  const pool = params.pool ?? open(resolved.model.provider);
  const listed = pool.walkOptions.listed;
  if (!listed) {
    return resolved;
  }
  const pinned = pool.walkOptions.restrictTo ?? pool.walkOptions.preferredProfile;
  const resolvedIsRouterDerived =
    resolved.profileId !== undefined &&
    pool.store !== undefined &&
    isRouterDerivedProfile(pool.store.profiles as Record<string, unknown>, resolved.profileId);
  if (!pinned && resolved.profileId !== undefined && listed.includes(resolved.profileId) && !resolvedIsRouterDerived) {
    params.onPool?.(pool);
    return resolved;
  }
  const routerTargets = createRouterProxyTargetCache({ cfg });
  const resolvedTargets = new Map<string, RouterProxyTarget>();
  const walk = createAccountWalk({
    provider: resolved.model.provider,
    // The account the list chooses is sent with this row: a sign-in only where it may (sign-in-destination.ts).
    model: resolved.model,
    modelId: resolved.model.id,
    ...(cfg ? { cfg } : {}),
    ...(pool.store ? { store: pool.store } : {}),
    ...pool.walkOptions,
    apiKeyOnly: !carriesNonApiKeyCredential(resolved.model, cfg),
    resolveRouterTarget: async ({ routerProvider, requestedProvider, requestedModelId, info }) => {
      if (normalizeProviderId(routerProvider) === normalizeProviderId(requestedProvider)) {
        return info.models.includes(requestedModelId)
          ? { model: resolved.model, routerModelId: requestedModelId }
          : undefined;
      }
      const found = await routerTargets.resolve({ routerProvider, requestedProvider, requestedModelId, info });
      if (!found) {
        return undefined;
      }
      resolvedTargets.set(info.profileId, found);
      return { model: found.resolved.model, routerModelId: found.routerModelId };
    },
  });
  const account = await walk.next();
  if (!account?.profileId) {
    // With `wait` the session stays on its own account and waits for its reset: it never moves along the profile.
    const moves = params.resolveModel !== undefined && pool.onLimit !== "wait" && !pool.walkOptions.restrictTo;
    const next = moves && params.resolveModel ? await nextInProfile(params, params.resolveModel) : undefined;
    if (next) {
      return next;
    }
    throw new ProtocolRequestError(
      503,
      `No account in this harness's list can serve ${resolved.model.provider} models now. Add one on Admin, Harnesses.`,
    );
  }
  const targetProvider = normalizeProviderId(account.provider ?? resolved.model.provider);
  const cachedTarget = resolvedTargets.get(account.profileId);
  const effectiveResolved = cachedTarget?.resolved ?? resolved;
  const effectiveModel =
    account.profileId !== resolved.profileId ||
    account.routerRoute ||
    targetProvider !== normalizeProviderId(resolved.model.provider)
      ? priceProtocolProxyModel(
          effectiveResolved.model,
          account.profileId,
          { agentDir: walk.agentDir, loadStore: () => walk.store },
          effectiveResolved.unpricedCost,
        )
      : effectiveResolved.model;
  // What the provider needs read for the account the list chose, as resolution read it for the one it found (GitHub
  // Copilot: that account's API host; re-review of lane O, E).
  try {
    await prepareProviderDispatch({
      provider: targetProvider,
      apiKey: account.apiKey, // secret-scan-ok -- the walk's credential, read for its host, never logged
      profileId: account.profileId,
      agentDir: resolvePlayerOneCodingAgentDir(),
    });
  } catch {
    throw new ProtocolRequestError(
      503,
      `The ${targetProvider} account this harness's list chose was refused by the provider. Connect it again on Admin, Accounts.`,
    );
  }
  params.onPool?.(pool);
  return {
    ...effectiveResolved,
    id: resolved.id,
    model: effectiveModel,
    apiKey: account.apiKey, // secret-scan-ok -- the walk's credential going into the call, never logged
    profileId: account.profileId,
    ...(account.routerRoute
      ? {
          routerRoute: { profileId: account.profileId, prefix: account.routerRoute.prefix },
          routerConnectionFrom: account.routerRoute.from,
        }
      : {}),
  };
}

/** The profile's next model after the asked one, of another provider, that an account in the list can serve now. */
async function nextInProfile(
  params: {
    resolved: ProtocolProxyModel;
    apiKeyId: string | undefined;
    cfg?: PlayerOneConfig;
    caller?: HarnessCaller;
    request?: HarnessRequestView;
    onPool?: (pool: HarnessPool) => void;
    openPool?: (provider: string) => HarnessPool;
  },
  resolveModel: (ref: string) => Promise<ProtocolProxyModel>,
): Promise<ProtocolProxyModel | undefined> {
  const chain = profiledSessionOfKey(params.apiKeyId)?.chain ?? [];
  const asked = `${params.resolved.model.provider}/${params.resolved.model.id}`;
  const from = chain.indexOf(asked);
  for (const ref of chain.slice(from + 1)) {
    if (ref.slice(0, ref.indexOf("/")) === params.resolved.model.provider) {
      continue;
    }
    try {
      const candidate = await resolveModel(ref);
      // No further move from here: one step along the profile per request, each its own walk of the list.
      const served = await servedFromHarnessList({
        resolved: candidate,
        apiKeyId: params.apiKeyId,
        ...(params.cfg ? { cfg: params.cfg } : {}),
        ...(params.caller ? { caller: params.caller } : {}),
        ...(params.request ? { request: params.request } : {}),
        ...(params.onPool ? { onPool: params.onPool } : {}),
        ...(params.openPool ? { openPool: params.openPool } : {}),
      });
      log.info(`evt=harness-profile-fallover key=${params.apiKeyId ?? ""} from=${asked} to=${ref}`);
      return served;
    } catch {
      // That model's provider cannot serve it either: the next one is tried.
    }
  }
  return undefined;
}
