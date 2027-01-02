import {
  parsePinnedModelOverride,
  resolveStoredSessionPinProfileId,
} from "../../agents/auth-profiles/payer-affinity.js";
import { loadModelCatalog } from "../../agents/model-catalog.js";
import { formatTerminalModelFailureForUser } from "../../agents/model-fallback-failure.js";
import {
  buildModelAliasIndex,
  getModelRefStatus,
  resolveAllowedModelRef,
  resolveBareModelRef,
  resolveHooksGmailModel,
  resolveModelRefFromString,
  type ModelRef,
} from "../../agents/model-selection.js";
import { noModelToRunOnFailure } from "../../agents/no-model-failure.js";
import type { ModelDecidedBy } from "../../agents/routing/decision-log.js";
import { deriveRoutingContextFromSessionKey, type RoutingContext } from "../../agents/routing/providers.js";
import {
  formatRoutePrimaryEntry,
  resolveAutoPickedModel,
  routeOfAutoPin,
  resolveNamedModel,
  resolveRoute,
  type ResolvedRoute,
} from "../../agents/routing/router.js";
import {
  resolveNamedEffortChoice,
  resolveSessionModelChoice,
  resolveSessionModelLadder,
  type SessionModelChoiceParams,
} from "../../agents/session-model-authority.js";
import { normalizeThinkLevel, type ThinkLevel } from "../../auto-reply/thinking.shared.js";
import { curatedSuccessor } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry, SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { autoPinOrigin } from "../../sessions/auto-model-pin.js";
import type { CronJob } from "../types.js";

type CronSessionModelOverrides = {
  modelOverride?: string;
  providerOverride?: string;
  authProfileOverride?: string;
  authProfileOverrideSource?: "auto" | "user";
  /** The session's pinned effort level, read as the other half of its pin. */
  thinkingLevel?: string;
  /** Who made the pin, and how Auto came to it when it did (`autoPinOrigin`). */
  modelInitiatedBy?: SessionEntry["modelInitiatedBy"];
  autoModelChoice?: SessionEntry["autoModelChoice"];
};

export type ResolveCronModelSelectionParams = {
  cfg: PlayerOneConfig;
  cfgWithAgentDefaults: PlayerOneConfig;
  sessionEntry: CronSessionModelOverrides;
  /**
   * What this fire is, as the router reads it (`cronRoutingContext`): its
   * agent, its session and the scope its run carries. With nothing pinned the
   * route asked with it gives the first model and the fallbacks together, so
   * the agent's own models and a rule for scheduled jobs decide both.
   */
  routingContext: RoutingContext;
  payload: CronJob["payload"];
  isGmailHook: boolean;
  /** The mail came in at the Gmail hook's own address, not only by what its body says. */
  atGmailHook?: boolean;
  /**
   * The fire runs in a chat it was aimed at (`sessionTarget` `current` or
   * `session:<key>`), so a pin on that session is the chat's, not the job's.
   */
  runsInChat?: boolean;
};

export type ResolveCronModelSelectionResult =
  | {
      ok: true;
      provider: string;
      model: string;
      /** Optional `@profileId` payer-affinity pin carried from the route primary, job pin, or session pin. */
      profileId?: string;
      /** A person named `profileId` for this run, in the Gmail hook's setting (`person-named-account.ts`). */
      accountNamedByPerson?: true;
      /**
       * The level somebody named for this run, when anybody did. Absent means
       * nothing did and the thinking ladder decides
       * (agents/thinking-resolution.ts), which is what it already does for
       * every attempt.
       */
      effort?: ThinkLevel;
      /**
       * The route the default came from, carried for its per-entry thinking
       * levels (`ResolvedRoute.thinking`): each attempt of the run resolves its
       * own level from it (agents/thinking-resolution.ts).
       */
      route?: ResolvedRoute;
      /** Which tier chose the model, for the run's decision line (agents/routing/decision-log.ts). */
      decidedBy: CronModelDecidedBy;
      /**
       * For a model the job names as a catalogue name (`opus`): its provider's next model, once this one is refused
       * (`resolveNamedModel`). Absent for an exact model, which is the job's own choice, and for the route's.
       */
      nextAfterRefusal?: () => ModelRef | undefined;
      /** The route of the rule Auto chose the chat's pin from (`routeOfAutoPin`): the job's fallbacks follow it. */
      autoPinRoute?: ResolvedRoute;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * The tiers a scheduled job's first model comes from, in order, as its
 * decision line names them (Frank, 2026-11-16, "first its pin if it has
 * one"): the job's own pin, then the pin of the chat it was aimed at, the
 * operator's explicit pick for that chat, then the route asked as the job.
 */
export type CronModelDecidedBy = Extract<ModelDecidedBy, "job-pin" | "chat-pin" | "route">;

/**
 * What decided a job's model, from the shared ladder's tier: the job's own
 * model is its pin; a pin on the session the fire runs in is the job's own on
 * its own session and the chat's on a chat the job was aimed at.
 */
export function cronTierDecidedBy(source: string, runsInChat: boolean): CronModelDecidedBy {
  if (source === "run") {
    return "job-pin";
  }
  if (source === "session-pin") {
    return runsInChat ? "chat-pin" : "job-pin";
  }
  return "route";
}

/**
 * The fallback chain a fire hands the walk, from the route asked as the fire:
 * its fallbacks when the route chose the first model, and the route's own
 * first model ahead of them when a pin chose it, so the route's head is still
 * tried (the walk drops a candidate equal to the model it started on).
 */
export function cronFallbacks(selection: {
  decidedBy: CronModelDecidedBy;
  route?: ResolvedRoute;
  autoPinRoute?: ResolvedRoute;
}): string[] | undefined {
  const route = selection.autoPinRoute ?? selection.route;
  if (!route) {
    return undefined;
  }
  const primaryEntry = formatRoutePrimaryEntry(route);
  if (selection.decidedBy === "route" || !primaryEntry) {
    return route.fallbacks;
  }
  return [primaryEntry, ...route.fallbacks];
}

/** The run scope every fire of the scheduler carries, as a rule names it (Advanced Routing's "Scheduled jobs"). */
export const CRON_ROUTING_SCOPE = "cron";

/**
 * The router's context for one scheduled fire (Frank, 2026-11-16: a job runs
 * on its own pin, else its agent's models and the rules for jobs): its agent,
 * what the key of the session it runs in says about the run, and the `cron`
 * scope for a fire of the scheduler. A webhook's run keeps the scope its own
 * key carries. Not `taskKind: "job"`: that names the workers of a multi-agent
 * job (Advanced Routing's "Job workers"), which a scheduled job is not. No
 * `sessionId`: a chat's own route (`routing set_chat`) and an activation are
 * that chat's, and would sit in front of the rule for scheduled jobs and the
 * agent's own models for a job aimed at the chat.
 */
export function cronRoutingContext(params: {
  agentId: string;
  sessionKey: string;
  fromScheduler: boolean;
  poolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
  sessionPoolProofUnreadable?: true;
  projectId?: string;
  /** The account the chat the job runs in is on. */
  chatAccount?: string;
}): RoutingContext {
  const poolId = params.poolId?.trim();
  const projectId = params.projectId?.trim();
  return {
    agentId: params.agentId,
    ...deriveRoutingContextFromSessionKey(params.sessionKey),
    ...(params.fromScheduler ? { scope: CRON_ROUTING_SCOPE } : {}),
    ...(poolId ? { poolId } : {}),
    ...(poolId && params.sessionPoolAssignedBy ? { sessionPoolAssignedBy: params.sessionPoolAssignedBy } : {}),
    ...(poolId && params.sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
    ...(poolId && params.sessionPoolProofUnreadable ? { sessionPoolProofUnreadable: true as const } : {}),
    ...(projectId ? { projectId } : {}),
    ...(params.chatAccount ? { chatAccount: params.chatAccount } : {}),
  };
}

/**
 * A ref moved to the model that replaced it, when the catalogue superseded it.
 * Every other way a model reaches a turn already takes this step (the chat's
 * pin, routing chains, config pins); a model named on the job itself arrives
 * raw, so without it a superseded id is refused as unknown, or is run as-is,
 * instead of running on its successor.
 */
function supersededRef(ref: ModelRef): ModelRef {
  const successor = curatedSuccessor(ref.provider, ref.model);
  return successor ? { provider: ref.provider, model: successor } : ref;
}

/**
 * A job's own model as the catalogue reads it: a bare id one catalogue model
 * answers to (or one the operator's order or configured models settle) becomes
 * its full ref, so a stored bare job model runs on the model it names rather
 * than on whatever provider the default happens to be. Anything else is
 * returned as written, for the alias index and admission below.
 */
function bareOrQualified(cfg: PlayerOneConfig, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("/")) {
    return raw;
  }
  const resolved = resolveBareModelRef(trimmed, cfg);
  return resolved.kind === "resolved" ? `${resolved.ref.provider}/${resolved.ref.model}` : raw;
}

/**
 * A tier's raw model string with a superseded model replaced by its successor,
 * parsed the way admission parses it (aliases and the default provider), so a
 * bare or aliased name moves too. Admission then checks the successor, which
 * is what an allowlist naming the superseded model admits. Anything that does
 * not parse, or names a current model, is returned as written.
 */
function supersedeRawModel(params: { cfg: PlayerOneConfig; raw: string; defaultProvider?: string }): string {
  const resolved = resolveModelRefFromString({
    raw: params.raw,
    defaultProvider: params.defaultProvider,
    cfg: params.cfg,
    aliasIndex: buildModelAliasIndex({ cfg: params.cfg, defaultProvider: params.defaultProvider }),
  });
  if (!resolved) {
    return params.raw;
  }
  const moved = supersededRef(resolved.ref);
  return moved === resolved.ref ? params.raw : `${moved.provider}/${moved.model}`;
}

/**
 * Which model and effort run one scheduled fire.
 *
 * The ORDER is not this module's any more: it belongs to the one resolver
 * every other path reads (`agents/session-model-authority.ts`), which cron
 * asks for the tiers highest-first and then resolves against the catalogue.
 * Cron keeps exactly two facts of its own, and both are here because they are
 * cron's alone:
 *
 *   The gmail hook's configured model (`hooks.gmail.model`) is a tier the
 *   shared resolver has never heard of. It sits between the run tier and the
 *   session pin -- named for a hook run, but operator config rather than a
 *   per-job choice, so it stays lenient where the payload's model is strict.
 *
 *   The floor is an ANSWER, not an absence. A spawn with nothing named leaves
 *   the model unpinned and lets the router resolve it at run time; a cron run
 *   has to hand `runWithModelFallback` a primary, so the route asked with the
 *   fire's own context (`cronRoutingContext`) stands in for the chain tier and
 *   travels beside it, its fallbacks with it. Until 2026-11-16 it was asked
 *   with no context, so a job's first model ignored its agent's own models and
 *   every rule while its fallbacks followed the agent's (the production sweep,
 *   surprise 1).
 *
 * The order (Frank, 2026-11-16, "first its pin if it has one", settled by the
 * coordinator the same day): the job's own pin (`job-pin`: the model named on
 * the job, the Gmail hook's model for that hook's runs, or a pin on the job's
 * own session); with none, the pin of the chat the job was aimed at
 * (`chat-pin`), the operator's explicit pick for that chat; then the route
 * asked as the job (`route`): a rule for scheduled jobs, then its agent's own
 * models, then the Default order. `subagents.model` is not a job's: it is the
 * default for an agent's sub-agents, and a scheduled job is not one.
 *
 * A payload model wins for the run it starts, above a pin on the session that
 * run happens in, and is never written to that pin (the operator's cron
 * ruling, 2026-09-09; private-repo/1p/plans/agent-model-choice/PLAN.md). The run is a fact,
 * the pin is a wish: a nightly job keeps its configured model however the chat
 * has been repinned, and whoever uses that chat keeps their own choice.
 */
export async function resolveCronModelSelection(
  params: ResolveCronModelSelectionParams,
): Promise<ResolveCronModelSelectionResult> {
  // The route for this fire, asked as what it is: its agent's own models and
  // a rule for scheduled jobs decide it, and its per-entry thinking levels and
  // fallbacks travel with the selection. No primary with no provider
  // connected: a job model, the gmail hook's model or the session's pin may
  // still name one, and the fire refuses at the end when none does. A rule or
  // a Default order set to Auto pick serves its own first model here: a
  // scheduled job never asks the decision model (Frank, 2026-11-16).
  const route = resolveRoute({ cfg: params.cfgWithAgentDefaults, context: params.routingContext });
  if (route.source === "none" && route.poolRefused) {
    return { ok: false, error: route.reason };
  }
  const resolvedDefault = route.primary;
  // The provider a bare pin is read against: the route's. With none (no
  // provider connected), a bare id resolves through the catalogue.
  const defaultProvider = resolvedDefault?.provider;
  const defaultModel = resolvedDefault?.model;

  let catalog: Awaited<ReturnType<typeof loadModelCatalog>> | undefined;
  const loadCatalogOnce = async () => {
    if (!catalog) {
      catalog = await loadModelCatalog({ config: params.cfgWithAgentDefaults });
    }
    return catalog;
  };

  const payload = params.payload.kind === "agentTurn" ? params.payload : undefined;

  // A level nobody can read is a refusal, not a silent drop to the ladder: the
  // job named one meaning to change it, and cron is the surface where a silent
  // drop goes unnoticed for months. Same sentence every other path uses.
  const payloadEffortRaw = payload?.thinking?.trim() || undefined;
  if (payloadEffortRaw) {
    const namedEffort = resolveNamedEffortChoice(payloadEffortRaw);
    if (!namedEffort.ok) {
      return { ok: false, error: namedEffort.refusal.message };
    }
  }

  const authority: SessionModelChoiceParams = {
    cfg: params.cfgWithAgentDefaults,
    // The run tier: what the operator named ON THE JOB, for this fire only.
    run: { model: payload?.model, effort: payloadEffortRaw },
    // The pin the target session carries, BOTH halves. Until the operator
    // ruled on it (2026-09-10) cron read the pinned model and ignored the
    // pinned level, so a job naming no level of its own took the model from
    // the pin and its effort from the instance defaults -- half a pin honoured
    // and half discarded, with nothing saying so. The tier is the same one the
    // model travels in, so a job that names its own level still outranks the
    // pin from the run tier above.
    sessionPin: {
      model: params.sessionEntry.modelOverride,
      provider: params.sessionEntry.providerOverride,
      effort: params.sessionEntry.thinkingLevel,
    },
    // `subagents.model` is the default for an agent's sub-agents, not a
    // scheduled job's own pin, so it is no tier here; nor is
    // `subagents.thinking`. Below the pin, the route asked with the fire's
    // context answers.
    roleDefault: null,
    roleDefaultEffort: null,
  };

  const hooksGmailEffort = params.isGmailHook ? normalizeThinkLevel(params.cfg.hooks?.gmail?.thinking) : undefined;
  const effort = resolveSessionModelChoice(authority).effort ?? hooksGmailEffort;
  const selected = (
    provider: string,
    model: string,
    decidedBy: CronModelDecidedBy,
    profileId?: string,
    nextAfterRefusal?: () => ModelRef | undefined,
  ): ResolveCronModelSelectionResult => ({
    ok: true,
    provider,
    model,
    ...(profileId ? { profileId } : {}),
    route,
    decidedBy,
    ...(effort ? { effort } : {}),
    ...(nextAfterRefusal ? { nextAfterRefusal } : {}),
  });
  const namedByPerson = (chosen: ResolveCronModelSelectionResult): ResolveCronModelSelectionResult =>
    chosen.ok && chosen.profileId ? { ...chosen, accountNamedByPerson: true } : chosen;
  /** `selected` for a model written as `raw`: a name such as `opus` stays with its provider when it is refused. */
  const selectedAs = (
    raw: string,
    ref: ModelRef,
    decidedBy: CronModelDecidedBy,
    profileId?: string,
    autoPin = false,
  ): ResolveCronModelSelectionResult => {
    const scope = { cfg: params.cfgWithAgentDefaults, poolId: route.poolId, ref };
    // The job is on the pin of the chat it was aimed at, and Auto made that pin: what holds for the chat holds for it.
    const origin = autoPin ? autoPinOrigin(params.sessionEntry) : undefined;
    const moving = origin
      ? resolveAutoPickedModel({ ...scope, context: params.routingContext, origin })
      : resolveNamedModel({
          ...scope,
          name: raw,
          ...(profileId ? { profileId } : { chatAccount: params.routingContext.chatAccount }),
        });
    const serving = moving?.ref ?? ref;
    const autoPinRoute = routeOfAutoPin({
      cfg: params.cfgWithAgentDefaults,
      context: params.routingContext,
      origin,
    });
    return {
      ...selected(serving.provider, serving.model, decidedBy, profileId, moving?.next),
      ...(autoPinRoute ? { autoPinRoute } : {}),
    };
  };

  const ladder = resolveSessionModelLadder(authority);

  // Cron's own tier, between the run tier and the session pin. Only reachable
  // when the payload named nothing, because a payload model either wins or
  // fails the run below.
  if (ladder[0]?.source !== "run") {
    const configuredGmailModelRef = params.isGmailHook ? resolveHooksGmailModel({ cfg: params.cfg }) : null;
    const hooksGmailModelRef = configuredGmailModelRef ? supersededRef(configuredGmailModelRef) : null;
    if (hooksGmailModelRef) {
      const gmailProfileId =
        typeof params.cfg.hooks?.gmail?.model === "string"
          ? parsePinnedModelOverride(params.cfg.hooks.gmail.model).profileId
          : undefined;
      const status = getModelRefStatus({
        cfg: params.cfg,
        catalog: await loadCatalogOnce(),
        ref: hooksGmailModelRef,
        defaultProvider,
        defaultModel,
      });
      if (status.allowed) {
        const chosen = selectedAs(params.cfg.hooks?.gmail?.model ?? "", hooksGmailModelRef, "job-pin", gmailProfileId);
        return params.atGmailHook ? namedByPerson(chosen) : chosen;
      }
    }
  }

  for (const candidate of ladder) {
    // A session pin stores its provider beside its model and is qualified with
    // the run's default provider when it has none -- as cron has always read
    // it, so a bare pinned id never reaches the alias index. Every other tier
    // is passed as written, aliases and all.
    const pinProvider = candidate.source === "session-pin" ? (candidate.provider ?? defaultProvider) : undefined;
    const rawCandidate = pinProvider
      ? `${pinProvider}/${candidate.model}`
      : bareOrQualified(params.cfgWithAgentDefaults, candidate.model);
    const candidateProfileId =
      parsePinnedModelOverride(rawCandidate).profileId ??
      (candidate.source === "session-pin"
        ? resolveStoredSessionPinProfileId({
            modelOverride: params.sessionEntry.modelOverride,
            authProfileOverride: params.sessionEntry.authProfileOverride,
            authProfileOverrideSource: params.sessionEntry.authProfileOverrideSource,
          })
        : undefined);
    const raw = supersedeRawModel({
      cfg: params.cfgWithAgentDefaults,
      raw: rawCandidate,
      defaultProvider,
    });
    const resolved = resolveAllowedModelRef({
      cfg: params.cfgWithAgentDefaults,
      catalog: await loadCatalogOnce(),
      raw,
      defaultProvider,
      defaultModel,
    });
    if ("error" in resolved) {
      if (candidate.source === "run") {
        // Strict, and by name -- the answer every model surface in this
        // release gives (the operator's cron ruling, 2026-09-09). It used to
        // warn and continue on the agent defaults for `model not allowed:`, so
        // a job the operator had deliberately pinned to a strong model could
        // run for months on a different one and report itself healthy.
        //
        // The line this draws is between "not permitted here", which will
        // never work, and "not answering just now", which is the fallback
        // chain's job: `resolveAllowedModelRef` refuses only on the admission
        // set (`buildAllowedModelSet` -- the allowlist and the catalogue) and
        // knows nothing about a provider being down or a model flagged
        // unavailable, so a merely unavailable model still reaches
        // `runWithModelFallback` and still walks the chain.
        // `resolved.error` already spells the model back.
        return { ok: false, error: resolved.error };
      }
      // Every tier below the run is a wish, not a fact: a stale pin or a role
      // default this instance no longer admits drops to the next tier rather
      // than killing a scheduled run.
      continue;
    }
    if (candidate.source === "run") {
      // Admission with no allowlist answers allowAny, so a model that exists
      // nowhere passes it and reaches the chain, which runs the job on the
      // routing default and calls it healthy: an invented Anthropic id ran on
      // the routing default in the 0.3.219 shakedown. The spawn path refuses
      // the same string by name; the run tier does too.
      // Fails OPEN on an empty catalogue, as the spawn path's check does: a
      // catalogue that has not built yet is "we do not know", not "unknown".
      const catalog = await loadCatalogOnce();
      const status = getModelRefStatus({
        cfg: params.cfgWithAgentDefaults,
        catalog,
        ref: resolved.ref,
        defaultProvider,
        defaultModel,
      });
      if (catalog.length > 0 && !status.inCatalog) {
        return {
          ok: false,
          error: `model unknown: ${resolved.key} is not a model this instance can resolve; nothing was substituted`,
        };
      }
    }
    return selectedAs(
      candidate.model,
      resolved.ref,
      cronTierDecidedBy(candidate.source, params.runsInChat === true),
      candidateProfileId,
      candidate.source === "session-pin",
    );
  }

  if (!resolvedDefault) {
    if (route.source === "none" && (route.poolRefused || route.removedAccountRefused)) {
      return { ok: false, error: route.reason };
    }
    // Nothing names a model: no route (no provider connected), no job model,
    // no pin. The fire refuses before dispatch, with the terminal failure's
    // auth arm every other turn path gives; it never picks a model.
    return {
      ok: false,
      error: formatTerminalModelFailureForUser(noModelToRunOnFailure(params.cfgWithAgentDefaults, route)),
    };
  }
  return selected(resolvedDefault.provider, resolvedDefault.model, "route", route.primaryProfileId);
}
