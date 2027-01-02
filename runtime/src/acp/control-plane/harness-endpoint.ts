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

import { displayHarnessModelRef } from "../../agents/harness-chat-model/model-ref.js";
import { ACCOUNT_POOLS_REPAIR, HARNESS_POOLS_UNREADABLE_REFUSAL } from "../../canon/account-pools-unreadable.js";
import { harnessDefinitionOf, harnessRunsOnOwnSignIn, isHarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { PoolHarnessAllowance } from "../../gateway/harness-pool/allowed-harnesses.js";
import type { HarnessPoolScope } from "../../gateway/harness-pool/effective-pool.js";
import {
  noPoolSetFix,
  type StartAccountSource,
  startAccountSourceWords,
} from "../../gateway/harness-pool/no-account-text.js";
import { KEPT_FOR_PICK_FIX } from "../../gateway/harness-pool/only-when-picked-text.js";
import type { HarnessRoutingAccount } from "../../gateway/harness-pool/plan-account.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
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
import { sessionTurnIsOperator } from "./operator-turn-slot.js";
import { type OwnSignInAccountFacts, ownSignInAccountRefusal, type OwnSignInChat } from "./own-sign-in-account.js";

const log = createSubsystemLogger("acp/harness-endpoint");

export type HarnessEndpointDeps = {
  /**
   * Whether Arc holds an account in the harness's list that may start it on the endpoint for its model (`routes`), has
   * no model to route it on (`no-model`: OpenCode with none and no rule), none that serves it, or only one that is
   * used only when picked (`plan-account.ts`).
   */
  routingAccount: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    sessionKey?: string;
    pinned?: string;
    pinnedNotByPerson?: boolean;
    profile?: string;
    profileNotByPerson?: boolean;
    /** The scope of a start on a picked pool; the session's own when left out. So below. */
    poolScope?: HarnessPoolScope;
  }) => Promise<HarnessRoutingAccount>;
  /** The session has had an endpoint key: it started routed. */
  wasRouted: (sessionKey: string) => Promise<boolean>;
  /** The models the endpoint serves the harness, and its own when served (`gateway/harness-pool/served-models.ts`). */
  servedModels: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    sessionKey?: string;
    pinned?: string;
    pinnedNotByPerson?: boolean;
    profile?: string;
    profileNotByPerson?: boolean;
    poolScope?: HarnessPoolScope;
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
  /** Whether the session's running turn is the operator's own (`operator-turn-slot.ts`); tests give their own. */
  turnIsOperator?: (sessionKey: string) => boolean;
  /**
   * The account Arc keeps for a harness's own sign-in on the computer an agent's row names, or none when that is no
   * paired computer (`own-sign-in-account.ts`). Absent: no account is looked at.
   */
  ownSignInAccount?: (params: {
    harness: string;
    machine: string;
    /** That computer's node, when the caller holds it. */
    nodeId?: string;
    /** The sign-in's own home on that computer; none for the account's own home. */
    home?: string;
    now: number;
    pinnedModel?: string;
    /** A chat that has run there before: who is signed in is read again when its sign-in was made again since. */
    chat?: OwnSignInChat;
    /** Read who is signed in on the computer now, whatever is stored. */
    signInChanged?: true;
  }) => Promise<OwnSignInAccountFacts | undefined>;
  /**
   * The refusal when the provider of a harness's own sign-in is switched off on Accounts: asked at every turn, since
   * such a session never reaches the endpoint, which refuses the others. Absent: not asked.
   */
  ownSignInProviderOff?: (harness: string) => Promise<string | undefined>;
  /** Enforces the settled pool's `allowedHarnesses` policy on start and resume. */
  poolAllowed?: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    sessionKey: string;
    poolScope?: HarnessPoolScope;
  }) => Promise<PoolHarnessAllowance>;
  /** What pays for the session, for a refusal; none when it can't be read. */
  payer?: (params: {
    harness: string;
    cfg: PlayerOneConfig;
    sessionKey: string;
    poolScope?: HarnessPoolScope;
  }) => Promise<StartAccountSource | undefined>;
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
  ownSignInProviderOff: async (harness) => (await loadRuntime()).ownSignInProviderOffRefusal(harness),
  poolAllowed: async (params) => await (await loadRuntime()).checkHarnessSessionPoolAllowed(params),
  payer: async (params) => await (await loadRuntime()).harnessSessionPayer(params),
};

type RouteHarnessSessionParams = {
  cfg: PlayerOneConfig;
  sessionKey: string;
  agent: string;
  runtime: AcpRuntime;
  deps: HarnessEndpointDeps;
  starting?: boolean;
  /** At a start: true only when a verified operator start opened the session; omitted fails closed. */
  forOperator?: boolean;
  /**
   * The session's runtime opening again on its stored harness session (a resume): its own sign-in's account is checked
   * as at a start, but for its limits (its rest and the quota hold), and against the account its chat was started on
   * (`startedAs`).
   */
  resuming?: boolean;
  /** The email its target recorded at the start (`SessionTarget.signIn.expectedEmail`), for a resume's check. */
  startedAs?: string;
  /** At a start: the account pool the person picked for the chat, which its row carries once the start is written. */
  pickedPoolId?: string;
  /** The model pinned on the session itself, when it has one. */
  pinnedModel?: string;
  /** No person named the account in it (`agents/agent-harness/model-account-source.ts`). */
  pinnedNotByPerson?: boolean;
  /** The routing profile a harness agent's row names; none for its harness's built-in one. */
  routingProfile?: string;
  /** True when an agent (rather than the operator) attached `routingProfile`. */
  profileNotByPerson?: boolean;
  /** The paired computer a harness agent's row names, where its session runs; none for this installation. */
  machine?: string;
  /** Its own sign-in's home on that computer (`signInHome`); none for the account's own home. */
  signInHome?: string;
};

/** Why a session does not go through the endpoint, and what to do about it, in words for the person. */
type Unrouted = { why: string; fix: string; failoverReason?: string };

/**
 * The route, and for a session that does not go through the endpoint, why not. A routed session whose turn finds no
 * key is refused that turn (`refused`), keeping its route, rather than run with no login at all.
 */
type RouteDecision = { routed: true; refused?: Unrouted } | ({ routed: false } & Unrouted);

const TRY_AGAIN = "Try again in a moment.";

/** Why a start stops at a routing entry whose named account can't be used, and what to do. */
function stoppedEntryReason(models: HarnessEndpointModels | undefined, forOperator: boolean): Unrouted | undefined {
  if (!models?.stoppedAtEntry) {
    return undefined;
  }
  const entry = displayHarnessModelRef(models.stoppedAtEntry) ?? "that model";
  if (!forOperator) {
    return {
      why: `the routing entry for ${entry} names an account that can't be used for it now`,
      fix: "Ask the operator.",
    };
  }
  return {
    why: `the routing entry for ${entry} names an account that can't be used for it now${models.stoppedBecause ? `: it ${models.stoppedBecause}` : ""}`,
    fix: "Make that account usable on Admin, Accounts & Pools and in the chat's account pool, or take the account out of the entry.",
  };
}

/** The pool a start is checked on when the person picked one for the chat: theirs, as its row will say. */
function pickedPoolScope(params: Pick<RouteHarnessSessionParams, "sessionKey" | "starting" | "pickedPoolId">): {
  poolScope?: HarnessPoolScope;
} {
  if (!params.starting || !params.pickedPoolId) {
    return {};
  }
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  return {
    poolScope: {
      ...(agentId ? { agentId } : {}),
      sessionPoolId: params.pickedPoolId,
      sessionPoolAssignedBy: "operator",
    },
  };
}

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
      { knownRefusal: true, ...(refusal.failoverReason ? { failoverReason: refusal.failoverReason } : {}) },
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
      { knownRefusal: true },
    );
  }
  const check = { ...params, machine: params.machine.trim() };
  await checkOwnSignInProvider(check);
  await checkOwnSignInPool(check);
  if (params.starting || params.resuming) {
    await checkOwnSignInAccount(check);
  }
  return false;
}

/** Whether this start or turn is the operator's own call. */
function isOperatorSessionCall(
  params: Pick<RouteHarnessSessionParams, "sessionKey" | "starting" | "forOperator"> & {
    deps: Pick<HarnessEndpointDeps, "turnIsOperator">;
  },
): boolean {
  return params.deps.turnIsOperator
    ? params.deps.turnIsOperator(params.sessionKey) === true
    : params.starting
      ? params.forOperator === true
      : sessionTurnIsOperator(params.sessionKey) === true;
}

/**
 * What the checks of a session on its harness's own sign-in read, at a start, a resume, or before its process starts
 * again (`own-sign-in-restart.ts`).
 */
type OwnSignInCheck = Pick<
  RouteHarnessSessionParams,
  | "cfg"
  | "sessionKey"
  | "agent"
  | "starting"
  | "forOperator"
  | "startedAs"
  | "pickedPoolId"
  | "pinnedModel"
  | "signInHome"
> & {
  machine: string;
  nodeId?: string;
  chat?: OwnSignInChat;
  signInChanged?: true;
  deps: Pick<
    HarnessEndpointDeps,
    "ownSignInProviderOff" | "poolAllowed" | "ownSignInAccount" | "turnIsOperator" | "now"
  >;
};

/** Throws when the provider of the harness's own sign-in is switched off. */
export async function checkOwnSignInProvider(params: Pick<OwnSignInCheck, "agent" | "deps">): Promise<void> {
  const refusal = await params.deps.ownSignInProviderOff?.(params.agent);
  if (refusal) {
    throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", refusal, { failoverReason: "no_usable_account" });
  }
}

/** Throws when the pool the session is on does not let it run on this harness or sign-in. */
export async function checkOwnSignInPool(params: OwnSignInCheck): Promise<void> {
  const { sessionKey, deps } = params;
  if (deps.poolAllowed && isHarnessId(params.agent)) {
    const allowance = await deps.poolAllowed({
      harness: params.agent,
      cfg: params.cfg,
      sessionKey,
      ...pickedPoolScope(params),
    });
    if (!allowance.ok) {
      const fix = isOperatorSessionCall(params) ? allowance.fix : undefined;
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", [allowance.error, fix].filter(Boolean).join(" "), {
        knownRefusal: true,
        failoverReason: allowance.code === "pool_unreadable" ? "unknown" : "no_usable_account",
      });
    }
  }
}

/**
 * Throws when the sign-in on that computer may not be used: parked, taken out of the list, expired or, at a start,
 * resting; and while the harness's settings can't be read. With no account yet (a first session ever there) it may, so
 * its first read can create it.
 */
export async function checkOwnSignInAccount(params: OwnSignInCheck): Promise<void> {
  const { sessionKey, deps } = params;
  if (deps.ownSignInAccount) {
    const now = (deps.now ?? Date.now)();
    let facts: OwnSignInAccountFacts | undefined;
    try {
      facts = await deps.ownSignInAccount({
        harness: params.agent,
        machine: params.machine,
        ...(params.nodeId ? { nodeId: params.nodeId } : {}),
        ...(params.signInHome ? { home: params.signInHome } : {}),
        now,
        ...(params.pinnedModel ? { pinnedModel: params.pinnedModel } : {}),
        ...(params.chat ? { chat: params.chat } : {}),
        ...(params.signInChanged ? { signInChanged: true as const } : {}),
      });
    } catch (error) {
      // An account that cannot be read now refuses nothing: the computer is still the deciding setting.
      log.warn(
        `evt=harness-own-sign-in-account-unread session=${sessionKey} error=${error instanceof Error ? error.name : "Error"}`,
      );
    }
    if (!facts && params.signInChanged) {
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        `${named(params.agent)} was not resumed: its sign-in changed there, and Arc couldn't read the account it keeps for it. Try again in a moment.`,
        { knownRefusal: true, failoverReason: "unknown" },
      );
    }
    let failoverReason: string | undefined;
    const refusal = facts
      ? ownSignInAccountRefusal({
          harness: named(params.agent),
          facts,
          now,
          ...(params.starting ? {} : { resuming: true }),
          ...(params.startedAs ? { startedAs: params.startedAs } : {}),
          ...(params.chat ? { chat: params.chat } : {}),
          ...((deps.turnIsOperator ?? sessionTurnIsOperator)(sessionKey) ? { forOperator: true } : {}),
          onFailoverReason: (reason) => {
            failoverReason = reason;
          },
        })
      : undefined;
    if (refusal) {
      log.info(
        `evt=harness-own-sign-in-refused session=${sessionKey} harness=${params.agent} profile=${facts?.profileId}`,
      );
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", refusal, {
        knownRefusal: true,
        ...(failoverReason ? { failoverReason } : {}),
      });
    }
  }
}

async function decideHarnessSessionRoute(params: RouteHarnessSessionParams): Promise<RouteDecision> {
  const { sessionKey, deps } = params;
  const harness = params.agent.trim().toLowerCase();
  const onPool = pickedPoolScope(params);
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
      allowance = await deps.poolAllowed({ harness, cfg: params.cfg, sessionKey, ...onPool });
    } catch (error) {
      log.warn(
        `evt=harness-endpoint-pool-allowance-unread session=${sessionKey} harness=${harness} error=${String(error)}`,
      );
      allowance = {
        ok: false,
        code: "pool_unreadable",
        error: HARNESS_POOLS_UNREADABLE_REFUSAL,
      };
    }
    if (!allowance.ok && allowance.code === "pool_unreadable") {
      // Its harness's own settings, when they are what can't be read: another repair than the project's pools.
      return await unrouted({
        ...(allowance.settingsFault ?? { why: "its account pools could not be read", fix: ACCOUNT_POOLS_REPAIR }),
        failoverReason: "unknown",
      });
    }
    if (!allowance.ok) {
      return await unrouted({
        why: allowance.error.replace(/\.\s*Nothing was started\.?$/u, ""),
        fix: "Update the account pool's Allowed harnesses setting or choose another pool.",
        failoverReason: "no_usable_account",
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
    ...(params.pinnedNotByPerson ? { pinnedNotByPerson: true } : {}),
    ...(profile ? { profile } : {}),
    ...(params.profileNotByPerson ? { profileNotByPerson: true } : {}),
  };
  const shownModel = displayHarnessModelRef(params.pinnedModel);
  const forOperator = isOperatorSessionCall(params);
  let routes: boolean;
  let reason: Unrouted;
  try {
    if (params.starting) {
      const account = await deps.routingAccount({ harness, cfg: params.cfg, sessionKey, ...pinned, ...onPool });
      routes = account === "routes";
      const payer = routes
        ? undefined
        : await deps.payer?.({ harness, cfg: params.cfg, sessionKey, ...onPool }).catch(() => undefined);
      // Run on another harness than its agent's own with no pool set: nothing can be added to what it reads.
      const otherList = payer && "listOf" in payer && payer.listOf !== harness ? payer.listOf : undefined;
      // Not known what pays: no pool or list is named, and nothing is to be added to one.
      const paying = payer && startAccountSourceWords(payer, harness);
      reason =
        account === "no-model"
          ? {
              why: `it has no model and ${named(harness)} brings none of its own`,
              fix: "Choose a model in the agent's settings.",
            }
          : account === "only-when-picked"
            ? {
                why: `the account ${paying ? `in ${paying} ` : ""}that can serve ${shownModel ?? "its models"} is used only when picked, because Chat is off for it`,
                fix: KEPT_FOR_PICK_FIX,
              }
            : {
                why: `no account ${paying ? `in ${paying}` : "that pays for this chat"} can serve ${shownModel ?? "its models"} now`,
                fix: !payer
                  ? `${TRY_AGAIN.slice(0, -1)}, or choose another model or routing profile in the agent's settings.`
                  : otherList
                    ? noPoolSetFix({ ownHarness: otherList, harness })
                    : "pool" in payer
                      ? "Add one there, switch Chat on for one there, or choose another model or routing profile in the agent's settings."
                      : "Ask your main assistant to add one to that list, switch Chat on for one there, or choose another model or routing profile in the agent's settings.",
              };
      if (!routes && account !== "no-model" && !params.pinnedModel) {
        // An entry that names the account is what to fix, not the list.
        const read = deps.servedModels({ harness, cfg: params.cfg, sessionKey, ...pinned, ...onPool });
        reason = stoppedEntryReason(await read.catch(() => undefined), forOperator) ?? reason;
      }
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
    reason = { why: "its account list could not be read just now", fix: TRY_AGAIN, failoverReason: "unknown" };
  }
  let models: HarnessEndpointModels | undefined;
  if (routes) {
    try {
      models = await deps.servedModels({ harness, cfg: params.cfg, sessionKey, ...pinned, ...onPool });
      if (bound) {
        models = keepBinding(models, bound, params.pinnedModel !== undefined);
      } else if (params.starting && models.entryAccounts) {
        // Only a start leaves them out: a chat read again after a restart may be on one, and is not let go.
        models = { ...models, entryAccounts: models.entryAccounts.filter((entry) => !entry.removed) };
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
      : shownModel
        ? {
            why: `Arc's endpoint does not serve ${shownModel}`,
            fix: "Choose another model or routing profile in the agent's settings.",
          }
        : models?.onlyForOtherHarnesses
          ? {
              why: `every entry of its routing profile is written for another harness, and none for ${named(harness)}`,
              fix: `Add an entry for ${named(harness)} to that profile, or choose another routing profile in the agent's settings.`,
            }
          : {
              // No model was chosen and none may be chosen for it: a profile's models are all unserved, or no account
              // on its provider is switched on (`served-models.ts`).
              why: `Arc's endpoint serves none of the models it may start on`,
              fix: "Choose a model or routing profile in the agent's settings.",
            };
    reason = stoppedEntryReason(models, forOperator) ?? reason;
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
    : { why: "no endpoint key could be made for its session just now", fix: TRY_AGAIN, failoverReason: "unknown" };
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

/**
 * The served list read now, with what the session started on kept: its profile, model, provider, level, surface, order,
 * the accounts a person named, and each model's harness names and whether it waited (`HarnessEndpointModel.waiting`),
 * since the harness's process keeps the names it was started with (Claude Code's `ANTHROPIC_DEFAULT_OPUS_MODEL`).
 */
function keepBinding(
  fresh: HarnessEndpointModels,
  bound: HarnessEndpointModels,
  /** The chat is on a model of its own now, which no routing entry speaks for. */
  ownModel: boolean,
): HarnessEndpointModels {
  const {
    main: _main,
    provider: _provider,
    thinking: _thinking,
    surface: _surface,
    chain: _chain,
    profile: _profile,
    stoppedAtEntry: _stoppedAtEntry,
    stoppedBecause: _stoppedBecause,
    leftAtLimit: _leftAtLimit,
    entryAccounts: freshEntries,
    ...served
  } = fresh;
  // An account a person named when the session started stays named for its life, though its agent's default moves.
  const personNamed = [...new Set([...(fresh.personNamedAccounts ?? []), ...(bound.personNamedAccounts ?? [])])];
  // An edit of the entry the session is on counts from the next turn. When that entry is gone, or the profile can't be
  // read, the session stays with the entries it had, so it isn't let go to another account.
  const onEntry = freshEntries?.some(({ model }) => model === `${bound.provider}/${bound.main}`);
  const had = (entry: { model: string; profileId?: string }) =>
    bound.entryAccounts?.some(({ model, profileId }) => model === entry.model && profileId === entry.profileId);
  const entryAccounts = (ownModel || onEntry ? freshEntries : (bound.entryAccounts ?? freshEntries))
    ?.filter((entry) => !entry.removed || had(entry))
    .map(({ model, profileId }) => ({ model, ...(profileId ? { profileId } : {}) }));
  return {
    ...served,
    ...(entryAccounts ? { entryAccounts } : {}),
    ...(personNamed.length > 0 ? { personNamedAccounts: personNamed } : {}),
    served: served.served.map((model) => {
      const started = bound.served.find((was) => was.id === model.id && was.provider === model.provider);
      if (!started) {
        return model;
      }
      const { waiting: _waiting, ...rest } = model;
      return { ...rest, names: started.names, ...(started.waiting ? { waiting: true as const } : {}) };
    }),
    ...(bound.main ? { main: bound.main } : {}),
    ...(bound.provider ? { provider: bound.provider } : {}),
    ...(bound.thinking ? { thinking: bound.thinking } : {}),
    ...(bound.surface ? { surface: bound.surface } : {}),
    ...(bound.chain ? { chain: bound.chain } : {}),
    ...(bound.leftAtLimit ? { leftAtLimit: bound.leftAtLimit } : {}),
    ...(bound.profile ? { profile: bound.profile } : {}),
  };
}
