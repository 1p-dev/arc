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
 * A harness agent on Arc's account (`agent_harness.account` is `arc`) never falls back to its own login: a session of
 * one that cannot go through Arc fails, saying why, rather than start on a login nobody gave it, whose failure would
 * point at the wrong fix (host.example.com, 21 Nov: an agent with no model was started on its harness's own login, and was
 * told to sign it in). A harness agent on its own login (`own`) never goes through Arc, even when Arc holds an account for it:
 * its sessions start on the harness's own login (the plan's "its own login stays possible"; the orchestrator, 21 Nov).
 * The start decides, as for every session, and a session keeps that for its life. A harness started by name, with no
 * agent's row, keeps the rule above.
 *
 * Otherwise never throws, and never turns a turn away: a start whose accounts cannot be read keeps its own login.
 */

import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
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
import { AcpRuntimeError } from "../runtime/errors.js";
import type { AcpRuntime } from "../runtime/types.js";

const log = createSubsystemLogger("acp/harness-endpoint");

export type HarnessEndpointDeps = {
  /**
   * Whether Arc holds an account in the harness's list that may start it on the endpoint for its model (`routes`), has
   * no model to route it on (`no-model`: OpenCode with none and no rule), or none that serves it (`plan-account.ts`).
   */
  routingAccount: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    pinned?: string;
    profile?: string;
  }) => Promise<HarnessRoutingAccount>;
  /** The session has had an endpoint key: it started routed. */
  wasRouted: (sessionKey: string) => Promise<boolean>;
  /** The models the endpoint serves the harness, and its own when served (`gateway/harness-pool/served-models.ts`). */
  servedModels: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    pinned?: string;
    profile?: string;
  }) => Promise<HarnessEndpointModels>;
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
  routingAccount: async (params) => (await loadRuntime()).harnessPoolRoutingAccount(params),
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
  /** The account a harness agent's row names (`arc` or `own`); none for a harness started by name. */
  account?: "arc" | "own";
  /** The routing profile a harness agent's row names; none for its harness's built-in one. */
  routingProfile?: string;
};

/** Why a session does not go through the endpoint, and what to do about it, in words for the person. */
type Unrouted = { why: string; fix: string };

/**
 * The route, and for a session that does not go through the endpoint, why not. A routed session of Arc's account whose
 * turn finds no key is refused that turn (`refused`), keeping its route, rather than run with no login at all.
 */
type RouteDecision = { routed: true; refused?: Unrouted } | ({ routed: false } & Unrouted);

const TRY_AGAIN = "Try again in a moment.";

/** The harness's name as a person reads it in a reason. */
function named(harness: string): string {
  return harnessDefinitionOf(harness)?.displayName ?? harness;
}

/**
 * Route the session through the endpoint when it should be, and answer whether it is. `starting` is the session's own
 * start (`initializeSession`), where the route is decided; every later start of its runtime and every turn keeps it.
 *
 * The answer is the route, recorded beside the session's key (`recordHarnessSessionRoute`), and it outlives the key: a
 * process spawned for a routed session after its key ended (a Trashed chat's cut turn, the probe of a kept handle) or
 * while none can be made (its chat halted, the seat store busy at a renewal) is not given the harness's own login. A
 * route that cannot be decided records the harness's own login, as it answers.
 */
export async function routeHarnessSession(input: RouteHarnessSessionParams): Promise<boolean> {
  // A harness with no sign-in of its own in Arc (GitHub Copilot CLI, Gemini CLI) is always on Arc's account, whatever
  // its row or its start says: a session the endpoint cannot route is refused, never run on a login of its own.
  const params: RouteHarnessSessionParams =
    harnessDefinitionOf(input.agent)?.login.kind === "none" ? { ...input, account: "arc" } : input;
  let routed = false;
  let decision: RouteDecision | undefined;
  try {
    decision = await decideHarnessSessionRoute(params);
    routed = decision.routed;
  } finally {
    recordHarnessSessionRoute(params.sessionKey, routed);
  }
  const refusal = decision?.routed ? decision.refused : decision;
  if (refusal && params.account === "arc") {
    log.info(`evt=harness-endpoint-arc-account-unrouted session=${params.sessionKey} harness=${params.agent}`);
    const ownLogin = harnessDefinitionOf(params.agent)?.login.kind !== "none";
    throw new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      ownLogin
        ? `This agent runs ${named(params.agent)} on Arc's account, and ${refusal.why}, so it was not started on ${named(params.agent)}'s own login. ${refusal.fix}`
        : `This agent runs ${named(params.agent)} through Arc's endpoint, and ${refusal.why}, so it was not started. ${refusal.fix}`,
    );
  }
  return routed;
}

async function decideHarnessSessionRoute(params: RouteHarnessSessionParams): Promise<RouteDecision> {
  const { sessionKey, deps } = params;
  const harness = params.agent.trim().toLowerCase();
  const unrouted = async (reason: Unrouted): Promise<RouteDecision> => {
    await deps.endKey(sessionKey, "released");
    return { routed: false, ...reason };
  };
  if (params.starting && params.account === "own") {
    // Its own login, whatever Arc holds: no accounts are read for it.
    return await unrouted({ why: "it is set to its own login", fix: "" });
  }
  if (params.runtime.routesThroughEndpoint?.({ agent: harness }) !== true) {
    return await unrouted({
      why: "this installation's harness backend cannot point it at Arc's endpoint",
      fix:
        harnessDefinitionOf(harness)?.login.kind === "none"
          ? `${named(harness)} has no sign-in of its own in Arc and runs only through Arc's endpoint, so it cannot run here.`
          : "Set the agent to its own login in its settings.",
    });
  }
  const pinned = {
    ...(params.pinnedModel ? { pinned: params.pinnedModel } : {}),
    ...(params.routingProfile ? { profile: params.routingProfile } : {}),
  };
  let routes: boolean;
  let reason: Unrouted;
  try {
    if (params.starting?.resumesOwnSession) {
      routes = false;
      reason = { why: "this chat resumes a session of its own login", fix: "Start a new chat." };
    } else if (params.starting) {
      const account = await deps.routingAccount({ harness, cfg: params.cfg, ...pinned });
      routes = account === "routes";
      reason =
        account === "no-model"
          ? {
              why: `it has no model and ${named(harness)} brings none of its own`,
              fix: "Choose a model in the agent's settings.",
            }
          : {
              why: `no account in ${named(harness)}'s account list (Admin, Harnesses) can serve ${params.pinnedModel ?? "its model"} now`,
              fix: "Add one to that list, or choose another model in the agent's settings.",
            };
    } else {
      // Routed when it holds a key, has had one, or its start here decided so (a start of Arc's account whose key waits
      // for its first turn).
      routes =
        heldHarnessSessionKey(sessionKey) !== undefined ||
        harnessSessionGoesThroughEndpoint(sessionKey) ||
        (await deps.wasRouted(sessionKey));
      reason = { why: "this chat's session started on its own login", fix: "Start a new chat." };
    }
  } catch (error) {
    // Unreadable now: a session that holds a key, or that this gateway already routed, keeps its route; a start, or a
    // session never routed here, keeps its own login.
    log.warn(`evt=harness-endpoint-route-unread session=${sessionKey} harness=${harness} error=${String(error)}`);
    routes =
      heldHarnessSessionKey(sessionKey)?.access !== undefined ||
      (!params.starting && harnessSessionGoesThroughEndpoint(sessionKey));
    reason = { why: "its account list could not be read just now", fix: TRY_AGAIN };
  }
  let models: HarnessEndpointModels | undefined;
  if (routes) {
    try {
      models = await deps.servedModels({ harness, cfg: params.cfg, ...pinned });
    } catch (error) {
      // A session already routed keeps its route and the models it was last given; a new one keeps its own login.
      log.warn(`evt=harness-endpoint-models-unread session=${sessionKey} harness=${harness} error=${String(error)}`);
      models = undefined;
      if (params.starting) {
        routes = false;
        reason = { why: "Arc's endpoint could not list its models just now", fix: TRY_AGAIN };
      }
    }
  }
  // A session that would start on a model the endpoint does not serve could not answer one turn (roll 120): it starts
  // on its own login instead. One already routed keeps its route.
  if (routes && params.starting && models?.main === undefined) {
    log.info(`evt=harness-endpoint-model-unserved session=${sessionKey} harness=${harness}`);
    routes = false;
    reason = models?.offWire
      ? {
          why: `${named(harness)} speaks a wire that can reach ${models.offWire} through no surface of Arc's endpoint`,
          fix: "Give the agent a routing profile whose first model is one its harness's own surface serves.",
        }
      : {
          why: `Arc's endpoint does not serve ${params.pinnedModel ?? "its model"}`,
          fix: "Choose another model or routing profile in the agent's settings.",
        };
  }
  if (!routes) {
    return await unrouted(reason);
  }
  const keyed = await deps.ensureKey({ sessionKey, harness, ...(models ? { models } : {}) });
  if (keyed) {
    return { routed: true };
  }
  const noKey = { why: "no endpoint key could be made for its session just now", fix: TRY_AGAIN };
  if (params.starting) {
    // A start of Arc's account that Arc can serve is routed, and its key is made at its first turn: a new chat's first
    // message starts its session before the chat's row is written, and a key for a session with no row is refused
    // (host.example.com, 21 Nov, `session-gone`). Any other start with no key keeps its own login for that start.
    return params.account === "arc" ? { routed: true } : { routed: false, ...noKey };
  }
  // A session already routed keeps its route when no key can be made this time: its processes get neither the endpoint
  // nor its harness's own login, and its next turn asks again. One of Arc's account is refused this turn, saying so.
  return params.account === "arc" ? { routed: true, refused: noKey } : { routed: true };
}
