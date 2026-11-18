/**
 * Whether a harness session the manager runs on this machine calls its models through Arc's endpoint, with an
 * endpoint key of its own, or through its own login (Frank, 2026-11-17: "every harness calls its models through Arc's
 * endpoints"; task `arc-harness-models-routed-through-arc-fall-over-at-a-limit`).
 *
 * The rule, one line for the operator: **a harness session goes through Arc when, as it starts, Arc holds an account
 * for it, and it keeps that for its whole life.** The account is in the harness's own list, for the provider the
 * harness's model comes from (`gateway/harness-pool/plan-account.ts`): a plan account (one that cannot bill, a Claude or
 * ChatGPT sign-in, a key on a plan), or, for a model outside the harness's own family, a key that bills which the
 * operator put in the list with their yes. Its backend must also be able to write that harness's endpoint settings
 * (`AcpRuntime.routesThroughEndpoint`). With none, the session keeps its own login exactly as before, so a harness that
 * works today goes on working, and so does every session started before this rule existed.
 *
 * Why at the start and for life: a harness keeps its conversation where its settings say (Codex under its home), so a
 * session that changed route between turns would lose it. A session started to resume a harness's own session (a
 * `resumeSessionId`) keeps its own login, where that session is. A session that started routed is known by its seat
 * keys' record (`seat-keys/harness-session.ts`), so it stays routed across restarts, halts and key renewals.
 *
 * Never throws, and never turns a turn away: a start whose accounts cannot be read keeps its own login.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  type HarnessEndpointModels,
  harnessSessionGoesThroughEndpoint,
  heldHarnessSessionKey,
  recordHarnessSessionRoute,
  takeHeldHarnessSessionKey,
} from "../../seat-keys/harness-session-registry.js";
import type { SeatKeyEndReason } from "../../seat-keys/types.js";
import type { AcpRuntime } from "../runtime/types.js";

const log = createSubsystemLogger("acp/harness-endpoint");

export type HarnessEndpointDeps = {
  /** Arc holds an account in the harness's list that may start it on the endpoint (`plan-account.ts`). */
  hasRoutingAccount: (params: { harness: string; cfg: PlayerOneConfig }) => Promise<boolean>;
  /** The session has had an endpoint key: it started routed. */
  wasRouted: (sessionKey: string) => Promise<boolean>;
  /** The models the endpoint serves the harness, and its own when served (`gateway/harness-pool/served-models.ts`). */
  servedModels: (params: { harness: string; cfg: PlayerOneConfig; pinned?: string }) => Promise<HarnessEndpointModels>;
  /** The session's endpoint key, made when it has none, carrying the models it may name; false when none can be made. */
  ensureKey: (params: { sessionKey: string; harness: string; models?: HarnessEndpointModels }) => Promise<boolean>;
  /**
   * End the session's key, if it holds one. Called without waiting: whatever it must do before a later start runs
   * (taking the key out of the registry) is done before its first await.
   */
  endKey: (sessionKey: string, reason: SeatKeyEndReason) => Promise<void>;
};

const loadRuntime = async () => await import("./harness-endpoint.runtime.js");

export const DEFAULT_HARNESS_ENDPOINT_DEPS: HarnessEndpointDeps = {
  hasRoutingAccount: async ({ harness, cfg }) => (await loadRuntime()).harnessPoolHasRoutingAccount({ harness, cfg }),
  wasRouted: async (sessionKey) => (await loadRuntime()).harnessSessionWasRouted(sessionKey),
  servedModels: async (params) => await (await loadRuntime()).readHarnessEndpointModels(params),
  ensureKey: async (params) => (await (await loadRuntime()).ensureHarnessSessionKey(params)) !== undefined,
  endKey: async (sessionKey, reason) => {
    // Out of the registry now, before any await, so a start that comes next cannot be given this key; most sessions
    // never held one, and then nothing loads.
    const held = takeHeldHarnessSessionKey(sessionKey);
    if (held) {
      await (await loadRuntime()).endTakenHarnessSessionKey(held, reason);
    }
  },
};

type RouteHarnessSessionParams = {
  cfg: PlayerOneConfig;
  sessionKey: string;
  agent: string;
  runtime: AcpRuntime;
  deps: HarnessEndpointDeps;
  starting?: { resumesOwnSession: boolean };
  /** The model pinned on the session itself, when it has one. */
  pinnedModel?: string;
};

/**
 * Route the session through the endpoint when it should be, and answer whether it is. `starting` is the session's own
 * start (`initializeSession`), where the route is decided; every later start of its runtime and every turn keeps it.
 *
 * The answer is the route, recorded beside the session's key (`recordHarnessSessionRoute`), and it outlives the key: a
 * process spawned for a routed session after its key ended (a Trashed chat's cut turn, the probe of a kept handle) or
 * while none can be made (its chat halted, the seat store busy at a renewal) is not given the harness's own login. A
 * route that cannot be decided records the harness's own login, as it answers.
 */
export async function routeHarnessSession(params: RouteHarnessSessionParams): Promise<boolean> {
  let routed = false;
  try {
    routed = await decideHarnessSessionRoute(params);
    return routed;
  } finally {
    recordHarnessSessionRoute(params.sessionKey, routed);
  }
}

async function decideHarnessSessionRoute(params: RouteHarnessSessionParams): Promise<boolean> {
  const { sessionKey, deps } = params;
  const harness = params.agent.trim().toLowerCase();
  if (params.runtime.routesThroughEndpoint?.({ agent: harness }) !== true) {
    await deps.endKey(sessionKey, "released");
    return false;
  }
  let routes: boolean;
  try {
    routes = params.starting
      ? !params.starting.resumesOwnSession && (await deps.hasRoutingAccount({ harness, cfg: params.cfg }))
      : heldHarnessSessionKey(sessionKey) !== undefined || (await deps.wasRouted(sessionKey));
  } catch (error) {
    // Unreadable now: a session that holds a key, or that this gateway already routed, keeps its route; a start, or a
    // session never routed here, keeps its own login.
    log.warn(`evt=harness-endpoint-route-unread session=${sessionKey} harness=${harness} error=${String(error)}`);
    routes =
      heldHarnessSessionKey(sessionKey)?.access !== undefined ||
      (!params.starting && harnessSessionGoesThroughEndpoint(sessionKey));
  }
  let models: HarnessEndpointModels | undefined;
  if (routes) {
    try {
      models = await deps.servedModels({
        harness,
        cfg: params.cfg,
        ...(params.pinnedModel ? { pinned: params.pinnedModel } : {}),
      });
    } catch (error) {
      // A session already routed keeps its route and the models it was last given; a new one keeps its own login.
      log.warn(`evt=harness-endpoint-models-unread session=${sessionKey} harness=${harness} error=${String(error)}`);
      models = undefined;
      if (params.starting) {
        routes = false;
      }
    }
  }
  // A session that would start on a model the endpoint does not serve could not answer one turn (roll 120): it starts
  // on its own login instead. One already routed keeps its route.
  if (routes && params.starting && models?.main === undefined) {
    log.info(`evt=harness-endpoint-model-unserved session=${sessionKey} harness=${harness}`);
    routes = false;
  }
  if (!routes) {
    await deps.endKey(sessionKey, "released");
    return false;
  }
  const keyed = await deps.ensureKey({ sessionKey, harness, ...(models ? { models } : {}) });
  // A start with no key keeps its own login for that start. A session already routed keeps its route when no key can be
  // made this time: its processes get neither the endpoint nor its harness's own login, and its next turn asks again.
  return keyed || !params.starting;
}
