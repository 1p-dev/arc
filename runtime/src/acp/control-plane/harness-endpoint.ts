/**
 * Routes a harness session the manager runs on this machine through Arc's endpoint, with an endpoint key of its own
 * (Frank, 2026-11-17: "every harness calls its models through Arc's endpoints"; 22 Nov 2026: "we can get rid of
 * harnesses using their own keys method ... it all should go through arc provider/router").
 *
 * The rule, one line for the operator: **a harness session goes through Arc, on the accounts of its harness's own list
 * and the models of its routing profile, or it does not start, saying why.** No harness has a login of its own to fall
 * back to: a session whose list holds no account for its models, or whose models the endpoint does not serve, fails
 * with what to fix, rather than start on a login nobody gave it, whose failure would point at the wrong fix (live check,
 * 21 Nov: an agent with no model was started on its harness's own login and told to sign it in).
 *
 * The route is decided at the session's start and kept for its life: a harness keeps its conversation where its
 * settings say (Codex under its home), and its routing profile is bound to its key (`HarnessEndpointModels.profile`).
 * A session that started routed is known by its seat keys' record (`seat-keys/harness-session.ts`), so it stays routed
 * across restarts, halts and key renewals. An ACP agent that is no harness Arc defines has no route and nothing to
 * refuse.
 *
 * One waiver (Frank, 26 Nov 2026): a harness on the person's own sign-in (`own-sign-in-on-machine`, Antigravity CLI
 * alone) is never routed and gets no endpoint key, and it starts only for a harness agent whose row names the paired
 * computer it runs on, where that sign-in was made. Anywhere else it is refused, saying so. Every other harness keeps
 * the rule above, a paired computer or not.
 */

import { harnessDefinitionOf, harnessRunsOnOwnSignIn, isHarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { PoolHarnessAllowance } from "../../gateway/harness-pool/allowed-harnesses.js";
import type { HarnessRoutingAccount } from "../../gateway/harness-pool/plan-account.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  type HarnessEndpointModels,
  harnessSessionGoesThroughEndpoint,
  heldHarnessSessionKey,
  recordHarnessSessionRoute,
  takeHeldHarnessSessionKey,
} from "../../seat-keys/harness-session-registry.js";
import type { SeatKeyEndReason } from "../../seat-keys/types.js";
import { resumeSentence } from "../../sessions/session-stopped.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type { AcpRuntime } from "../runtime/types.js";
import { type OwnSignInAccountFacts, ownSignInAccountRefusal } from "./own-sign-in-account.js";

const log = createSubsystemLogger("acp/harness-endpoint");

export type HarnessEndpointDeps = {
  /**
   * Whether Arc holds an account in the harness's list that may start it on the endpoint for its model (`routes`), has
   * no model to route it on (`no-model`: OpenCode with none and no rule), or none that serves it (`plan-account.ts`).
   */
  routingAccount: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    sessionKey?: string;
    pinned?: string;
    profile?: string;
  }) => Promise<HarnessRoutingAccount>;
  /** The session has had an endpoint key: it started routed. */
  wasRouted: (sessionKey: string) => Promise<boolean>;
  /** The models the endpoint serves the harness, and its own when served (`gateway/harness-pool/served-models.ts`). */
  servedModels: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    sessionKey?: string;
    pinned?: string;
    profile?: string;
  }) => Promise<HarnessEndpointModels>;
  /** The halt standing on the session's row, with its lead, or undefined when it is not stopped (`session-stopped.ts`). */
  stopOf?: (sessionKey: string) => Promise<{ haltedAt: number; lead?: string } | undefined>;
  /** The session's endpoint key, made when it has none, carrying the models it may name; false when none can be made. */
  ensureKey: (params: { sessionKey: string; harness: string; models?: HarnessEndpointModels }) => Promise<boolean>;
  /**
   * End the session's key, if it holds one. Called without waiting: whatever it must do before a later start runs
   * (taking the key out of the registry) is done before its first await.
   */
  endKey: (sessionKey: string, reason: SeatKeyEndReason) => Promise<void>;
  /**
   * The account Arc keeps for a harness's own sign-in on the computer an agent's row names, or none when that is no
   * paired computer (`own-sign-in-account.ts`). Absent: no account is looked at.
   */
  ownSignInAccount?: (params: {
    harness: string;
    machine: string;
    /** The sign-in's own home on that computer; none for the account's own home. */
    home?: string;
    now: number;
    pinnedModel?: string;
  }) => Promise<OwnSignInAccountFacts | undefined>;
  /** Enforces the settled pool's `allowedHarnesses` policy on start and resume. */
  poolAllowed?: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    sessionKey: string;
  }) => Promise<PoolHarnessAllowance>;
  now?: () => number;
};

type HarnessEndpointRuntimeModule = typeof import("./harness-endpoint.runtime.js");

let runtimePromise: Promise<HarnessEndpointRuntimeModule> | null = null;

const loadRuntime = (): Promise<HarnessEndpointRuntimeModule> => {
  runtimePromise ??= import("./harness-endpoint.runtime.js").catch((err: unknown) => {
    runtimePromise = null;
    throw err;
  });
  return runtimePromise;
};

export const DEFAULT_HARNESS_ENDPOINT_DEPS: HarnessEndpointDeps = {
  routingAccount: async (params) => (await loadRuntime()).harnessPoolRoutingAccount(params),
  wasRouted: async (sessionKey) => (await loadRuntime()).harnessSessionWasRouted(sessionKey),
  servedModels: async (params) => await (await loadRuntime()).readHarnessEndpointModels(params),
  stopOf: async (sessionKey) => (await loadRuntime()).harnessSessionStop(sessionKey),
  ensureKey: async (params) => (await (await loadRuntime()).ensureHarnessSessionKey(params)) !== undefined,
  endKey: async (sessionKey, reason) => {
    // Out of the registry now, before any await, so a start that comes next cannot be given this key; most sessions
    // never held one, and then nothing loads.
    const held = takeHeldHarnessSessionKey(sessionKey);
    if (held) {
      await (await loadRuntime()).endTakenHarnessSessionKey(held, reason);
    }
  },
  ownSignInAccount: async (params) => await (await loadRuntime()).readOwnSignInAccountFacts(params),
  poolAllowed: async (params) => await (await loadRuntime()).checkHarnessSessionPoolAllowed(params),
};

type RouteHarnessSessionParams = {
  cfg: PlayerOneConfig;
  sessionKey: string;
  agent: string;
  runtime: AcpRuntime;
  deps: HarnessEndpointDeps;
  starting?: boolean;
  /** The model pinned on the session itself, when it has one. */
  pinnedModel?: string;
  /** The routing profile a harness agent's row names; none for its harness's built-in one. */
  routingProfile?: string;
  /** The paired computer a harness agent's row names, where its session runs; none for this installation. */
  machine?: string;
  /** Its own sign-in's home on that computer (`signInHome`); none for the account's own home. */
  signInHome?: string;
};

/** Why a session does not go through the endpoint, and what to do about it, in words for the person. */
type Unrouted = { why: string; fix: string };

/**
 * The route, and for a session that does not go through the endpoint, why not. A routed session whose turn finds no
 * key is refused that turn (`refused`), keeping its route, rather than run with no login at all.
 */
type RouteDecision = { routed: true; refused?: Unrouted } | ({ routed: false } & Unrouted);

const TRY_AGAIN = "Try again in a moment.";

/** The harness's name as a person reads it in a reason. */
function named(harness: string): string {
  return harnessDefinitionOf(harness)?.displayName ?? harness;
}

/**
 * Route the session through the endpoint, and answer whether it is. `starting` is the session's own start
 * (`initializeSession`), where the route is decided; every later start of its runtime and every turn keeps it. A
 * session of a harness Arc defines that cannot go through Arc is refused with a sentence that says why and what to fix.
 *
 * The answer is the route, recorded beside the session's key (`recordHarnessSessionRoute`), and it outlives the key: a
 * process spawned for a routed session after its key ended (a Trashed chat's cut turn, the probe of a kept handle) or
 * while none can be made (its chat halted, the seat store busy at a renewal) is given no login at all.
 */
export async function routeHarnessSession(params: RouteHarnessSessionParams): Promise<boolean> {
  if (harnessRunsOnOwnSignIn(params.agent)) {
    return await routeOwnSignInSession(params);
  }
  let routed = false;
  let decision: RouteDecision | undefined;
  try {
    decision = await decideHarnessSessionRoute(params);
    routed = decision.routed;
  } finally {
    recordHarnessSessionRoute(params.sessionKey, routed);
  }
  const refusal = decision?.routed ? decision.refused : decision;
  if (refusal && harnessDefinitionOf(params.agent)) {
    log.info(`evt=harness-endpoint-unrouted session=${params.sessionKey} harness=${params.agent}`);
    throw new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      `${named(params.agent)} runs only through Arc's endpoint, and ${refusal.why}, so it was not started. ${refusal.fix}`,
    );
  }
  return routed;
}

/**
 * A session of a harness on the person's own sign-in: never routed, no endpoint key made, and started only on the
 * paired computer its agent's row names. With no computer it would start here, on whatever sign-in sits in this
 * installation's home, so it is refused.
 */
async function routeOwnSignInSession(params: RouteHarnessSessionParams): Promise<false> {
  const { sessionKey, deps } = params;
  recordHarnessSessionRoute(sessionKey, false);
  // It never holds one; a key left from anything else ends here, so none reaches its process.
  await deps.endKey(sessionKey, "released");
  if (!params.machine?.trim()) {
    log.info(`evt=harness-own-sign-in-unplaced session=${sessionKey} harness=${params.agent}`);
    throw new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      `${named(params.agent)} runs only on the paired computer where its own sign-in was made, and this session has no computer to run on, so it was not started. The operator sets its agent's computer on the agent's page; the ${harnessDefinitionOf(params.agent)?.setupSkill ?? "harness's setup"} skill says how to sign it in there.`,
    );
  }
  if (deps.poolAllowed && isHarnessId(params.agent)) {
    const allowance = await deps.poolAllowed({ harness: params.agent, cfg: params.cfg, sessionKey });
    if (!allowance.ok) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", allowance.error);
    }
  }
  // The account of the sign-in on that computer: parked, taken out of the list, expired or resting refuses the start.
  // None yet (a first session ever there) starts, so its first read can create it.
  if (params.starting && deps.ownSignInAccount) {
    const now = (deps.now ?? Date.now)();
    let facts: OwnSignInAccountFacts | undefined;
    try {
      facts = await deps.ownSignInAccount({
        harness: params.agent,
        machine: params.machine.trim(),
        ...(params.signInHome ? { home: params.signInHome } : {}),
        now,
        ...(params.pinnedModel ? { pinnedModel: params.pinnedModel } : {}),
      });
    } catch (error) {
      // An account that cannot be read now refuses nothing: the computer is still the deciding setting.
      log.warn(
        `evt=harness-own-sign-in-account-unread session=${sessionKey} error=${error instanceof Error ? error.name : "Error"}`,
      );
    }
    const refusal = facts ? ownSignInAccountRefusal({ harness: named(params.agent), facts, now }) : undefined;
    if (refusal) {
      log.info(
        `evt=harness-own-sign-in-refused session=${sessionKey} harness=${params.agent} profile=${facts?.profileId}`,
      );
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", refusal);
    }
  }
  return false;
}

async function decideHarnessSessionRoute(params: RouteHarnessSessionParams): Promise<RouteDecision> {
  const { sessionKey, deps } = params;
  const harness = params.agent.trim().toLowerCase();
  const unrouted = async (reason: Unrouted): Promise<RouteDecision> => {
    await deps.endKey(sessionKey, "released");
    return { routed: false, ...reason };
  };
  if (params.runtime.routesThroughEndpoint?.({ agent: harness }) !== true) {
    return await unrouted({
      why: "this installation's harness backend cannot point it at Arc's endpoint",
      fix: "It cannot run here.",
    });
  }
  if (deps.poolAllowed && isHarnessId(harness)) {
    let allowance: PoolHarnessAllowance;
    try {
      allowance = await deps.poolAllowed({ harness, cfg: params.cfg, sessionKey });
    } catch (error) {
      log.warn(
        `evt=harness-endpoint-pool-allowance-unread session=${sessionKey} harness=${harness} error=${String(error)}`,
      );
      allowance = {
        ok: false,
        code: "pool_unreadable",
        error: "Could not read the account pool for this session. Nothing was started.",
      };
    }
    if (!allowance.ok) {
      return await unrouted({
        why: allowance.error.replace(/\.\s*Nothing was started\.?$/u, ""),
        fix: "Update the account pool's Allowed harnesses setting or choose another pool.",
      });
    }
  }
  // What the session started on is its for its life: its process was spawned with that profile in its address and that
  // model in its settings, so a later turn reads its models through the same profile and keeps the same model, surface
  // and order. A change of its agent's profile ends its open sessions instead (`harnessChangeTightens`).
  const bound = params.starting ? undefined : heldHarnessSessionKey(sessionKey)?.access?.models;
  const profile = bound?.profile ?? params.routingProfile;
  const pinned = {
    ...(params.pinnedModel ? { pinned: params.pinnedModel } : {}),
    ...(profile ? { profile } : {}),
  };
  let routes: boolean;
  let reason: Unrouted;
  try {
    if (params.starting) {
      const account = await deps.routingAccount({ harness, cfg: params.cfg, sessionKey, ...pinned });
      routes = account === "routes";
      reason =
        account === "no-model"
          ? {
              why: `it has no model and ${named(harness)} brings none of its own`,
              fix: "Choose a model in the agent's settings.",
            }
          : {
              why: `no account in ${named(harness)}'s account list (Admin, Harnesses) can serve ${params.pinnedModel ?? "its models"} now`,
              fix: "Add one to that list, or choose another model or routing profile in the agent's settings.",
            };
    } else {
      // Routed when it holds a key, has had one, or its start here decided so (a start whose key waits for its first
      // turn).
      routes =
        heldHarnessSessionKey(sessionKey) !== undefined ||
        harnessSessionGoesThroughEndpoint(sessionKey) ||
        (await deps.wasRouted(sessionKey));
      reason = { why: "this chat's session started before harnesses ran only through Arc", fix: "Start a new chat." };
    }
  } catch (error) {
    // Unreadable now: a session that holds a key, or that this gateway already routed, keeps its route; a start, or a
    // session never routed here, is refused this time.
    log.warn(`evt=harness-endpoint-route-unread session=${sessionKey} harness=${harness} error=${String(error)}`);
    routes =
      heldHarnessSessionKey(sessionKey)?.access !== undefined ||
      (!params.starting && harnessSessionGoesThroughEndpoint(sessionKey));
    reason = { why: "its account list could not be read just now", fix: TRY_AGAIN };
  }
  let models: HarnessEndpointModels | undefined;
  if (routes) {
    try {
      models = await deps.servedModels({ harness, cfg: params.cfg, sessionKey, ...pinned });
      if (bound) {
        models = keepBinding(models, bound);
      }
    } catch (error) {
      // A session already routed keeps its route and the models it was last given; a new one is refused this time.
      log.warn(`evt=harness-endpoint-models-unread session=${sessionKey} harness=${harness} error=${String(error)}`);
      models = undefined;
      if (params.starting) {
        routes = false;
        reason = { why: "Arc's endpoint could not list its models just now", fix: TRY_AGAIN };
      }
    }
  }
  // A session that would start on a model the endpoint does not serve could not answer one turn (roll 120): it is
  // refused. One already routed keeps its route.
  if (routes && params.starting && models?.main === undefined) {
    log.info(`evt=harness-endpoint-model-unserved session=${sessionKey} harness=${harness}`);
    routes = false;
    reason = models?.offWire
      ? {
          why: `${named(harness)} speaks a wire that can reach ${models.offWire} through no surface of Arc's endpoint`,
          fix: "Give the agent a routing profile whose first model is one its harness's own surface serves.",
        }
      : params.pinnedModel
        ? {
            why: `Arc's endpoint does not serve ${params.pinnedModel}`,
            fix: "Choose another model or routing profile in the agent's settings.",
          }
        : {
            // No model was chosen and none may be chosen for it: a profile's models all unserved, or a harness that
            // bills per token, which gets no model nobody chose (`served-models.ts`).
            why: `Arc's endpoint serves none of the models it may start on`,
            fix: "Choose a model or routing profile in the agent's settings.",
          };
  }
  if (!routes) {
    return await unrouted(reason);
  }
  const keyed = await deps.ensureKey({ sessionKey, harness, ...(models ? { models } : {}) });
  if (keyed) {
    return { routed: true };
  }
  // A stopped session gets no key until it is resumed: say so, never "try again", which waits on nothing (A-1125-42).
  const stop = await deps.stopOf?.(sessionKey);
  const noKey = stop
    ? { why: "its session is stopped (halted by its lead or the operator)", fix: resumeSentence(stop) }
    : { why: "no endpoint key could be made for its session just now", fix: TRY_AGAIN };
  if (params.starting) {
    // A start Arc can serve is routed, and its key is made at its first turn: a new chat's first message starts its
    // session before the chat's row is written, and a key for a session with no row is refused (live check, 21 Nov,
    // `session-gone`).
    return { routed: true };
  }
  // A session already routed keeps its route when no key can be made this time: its processes get no endpoint and no
  // login, and this turn is refused, saying so; its next turn asks again.
  return { routed: true, refused: noKey };
}

/** The served list read now, with what the session started on kept: its profile, model, provider, level, surface and order. */
function keepBinding(fresh: HarnessEndpointModels, bound: HarnessEndpointModels): HarnessEndpointModels {
  const {
    main: _main,
    provider: _provider,
    thinking: _thinking,
    surface: _surface,
    chain: _chain,
    profile: _profile,
    ...served
  } = fresh;
  return {
    ...served,
    ...(bound.main ? { main: bound.main } : {}),
    ...(bound.provider ? { provider: bound.provider } : {}),
    ...(bound.thinking ? { thinking: bound.thinking } : {}),
    ...(bound.surface ? { surface: bound.surface } : {}),
    ...(bound.chain ? { chain: bound.chain } : {}),
    ...(bound.profile ? { profile: bound.profile } : {}),
  };
}
