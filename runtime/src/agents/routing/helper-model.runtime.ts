/**
 * The I/O half of a helper job's model choice (`helper-model.ts`): the facts
 * the choice reads, gathered from the operator's routing rules, the judge
 * service and the Model Router, for one job's routing scope.
 *
 * A `*.runtime.ts` boundary, loaded with a dynamic import only when a helper
 * job runs, so the router, the routing store and the judge service stay out of
 * every module that merely imports a tool (runtime/AGENTS.md, lazy loading).
 */

import { CHAT_ROW_UNREADABLE_POOL_REFUSAL } from "../../canon/account-pools-unreadable.js";
import { curatedJudgementModelIdsForProvider } from "../../catalog/curated-models.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import type { RoutingPredicate } from "../../config/types.model-routing.js";
import { resolveJudgementTarget } from "../../judge/service.js";
import { judgementTurnRefusal } from "../../judge/turn-refusal.js";
import { accountAllowsJob } from "../model-picks.js";
import {
  type JobAccount,
  jobAccount,
  type JobModel,
  type JobModelEntry,
  resolveModelForJob,
} from "../model-selection.js";
import { effectiveTurnUseContext, runInTurnUseScope } from "../turn-use-scope.js";
import { chooseHelperModel, type HelperChoice, type HelperEntry, type RoutedChain } from "./helper-model.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "./pool-fence-seen.js";
import { assignedPayingPoolIdOf, type ResolvedPoolRef } from "./session-pool-rule.js";
import { resolveSessionPoolScope } from "./session-pool-scope.js";
import { readRoutingTable } from "./store.js";

export type HelperModelContext = {
  agentId: string;
  sessionKey?: string;
  config?: PlayerOneConfig;
  agentDir?: string;
  /** Internal-only already-resolved pool for this turn/run; looked up directly without re-judging. */
  resolvedPool?: ResolvedPoolRef;
  /** Optional explicit Account Pool ID fencing helper model routing and credentials. */
  poolId?: string;
  /** Optional project ID for pool hierarchy resolution when `poolId` is unset. */
  projectId?: string;
  /** The provider and model serving the calling agent's current turn. */
  modelProvider?: string;
  modelId?: string;
  /** The clock deadlines and latencies read, in milliseconds; `Date.now`
   *  unless a caller fixes it. */
  now?: () => number;
};

/**
 * Resolve the active Account Pool scope for a helper job from explicit ctx, session row, agent pool, or project pool.
 * Pools that cannot be read give the id that refuses every stored account (`payingPoolIdOf`).
 */
export function resolveHelperPoolScope(ctx: HelperModelContext): { poolId?: string; projectId?: string } {
  const { resolved, projectId } = resolveSessionPoolScope(ctx);
  const poolId = assignedPayingPoolIdOf(resolved);
  return {
    ...(poolId ? { poolId } : {}),
    ...(projectId ? { projectId } : {}),
  };
}

/**
 * Runs `fn` with the pool the helper job's context names as the pool its side calls pay from (a decision, a search
 * ranking): the pool the run's scope already carries when it has one, else the context's (`resolveHelperPoolScope`:
 * its `poolId`, its session's, its agent's, its project's). A job called outside any run (a tool door, a plugin) names
 * its pool through its context and the call still follows it. Default Pool, or none known, adds nothing: the call reads
 * Default as it always has. The turn's own flags are the scope's, never widened (`runInTurnUseScope` joins them).
 */
export function withHelperPoolScope<T>(ctx: HelperModelContext, fn: () => T): T {
  const current = effectiveTurnUseContext(undefined);
  if (current.poolId) {
    return fn();
  }
  const { poolId } = resolveHelperPoolScope(ctx);
  return poolId ? runInTurnUseScope({ ...current, poolId }, fn) : fn();
}

/**
 * The job: its routing scope, and its name in a sentence an operator reads.
 * `judgement: false` keeps it off judgement models, whose vendor is not the
 * agent's own: a sandboxed agent's browser locate never sends page text there,
 * as `decide` itself is kept out of the sandbox.
 */
export type HelperJob = { scope: string; label: string; judgement?: boolean };

/**
 * Whether a rule's conditions name the job's scope themselves: a `scope`
 * condition equal to it, or listing it. A rule that only happens to match the
 * job's run (every run of one agent, say) is that agent's chat model, not a
 * choice for the job (#841: an agent's general rule sent its searches to its
 * flagship, which ranked in 7.4 s and showed nothing).
 */
export function ruleTargetsScope(when: readonly RoutingPredicate[] | undefined, scope: string): boolean {
  return (when ?? []).some(
    (predicate) =>
      predicate.provider === "scope" &&
      (Array.isArray(predicate.value)
        ? (predicate.op ?? "in") !== "matches" && predicate.value.includes(scope)
        : (predicate.op ?? "eq") === "eq" && predicate.value === scope),
  );
}

/** A job's model and the rest of its chain, as helper entries. */
function chainOf(job: JobModel): RoutedChain {
  const entry = ({ ref, thinking, profileId, allowedProfileIds }: JobModelEntry): HelperEntry => ({
    provider: ref.provider,
    model: ref.model,
    ...(thinking ? { level: thinking } : {}),
    ...(profileId ? { profileId } : {}),
    ...(allowedProfileIds ? { allowedProfileIds } : {}),
  });
  const next = (job.fallbacks ?? []).map(entry);
  return { ...entry(job), ...(next.length > 0 ? { next } : {}) };
}

export type HelperModelChooser = {
  choose: () => HelperChoice | null;
  /**
   * The chat fallback below the decision-model step (fast pick, else session
   * model), honouring the same pool, account-terms and unattended-work gates.
   * Used when an automatic decision-model pick fails at runtime.
   */
  chooseChatFallback?: () => HelperChoice | null;
  /**
   * Why `choose` found nothing, when the account's terms, its refusal for this turn or pools that cannot be read are
   * the reason.
   */
  noModelReason: () => string | undefined;
};

export function createHelperModelChooser(ctx: HelperModelContext, job: HelperJob): HelperModelChooser {
  const cfg = () => ctx.config ?? loadConfig();
  const poolScope = () => {
    const { resolved, projectId, rowUnreadable } = resolveSessionPoolScope(ctx);
    const resolvedPool: ResolvedPoolRef = {
      poolId: resolved.poolId,
      source: resolved.source,
      ...(resolved.storeUnavailableFenced ? { storeUnavailableFenced: true as const } : {}),
    };
    const poolId = assignedPayingPoolIdOf(resolved);
    return {
      resolvedPool,
      ...(poolId ? { poolId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(rowUnreadable ? { rowUnreadable } : {}),
    };
  };
  /** The job's account (`jobAccount`): the model the calling turn runs on,
   *  attended; with no turn behind the call (the operator's tools invoke),
   *  the model a turn of this agent would run on, unattended. */
  const account = (): JobAccount | undefined => {
    try {
      const scope = poolScope();
      return jobAccount({
        cfg: cfg(),
        agentId: ctx.agentId,
        resolvedPool: scope.resolvedPool,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(ctx.modelProvider?.trim() && ctx.modelId?.trim()
          ? { turn: { provider: ctx.modelProvider.trim(), model: ctx.modelId.trim() } }
          : {}),
      });
    } catch {
      return undefined;
    }
  };
  let refusedReason: string | undefined;
  /** Pools that cannot be read: the job has no model, on an account that needs no sign-in either. */
  const poolsUnreadable = (): boolean => {
    const { resolvedPool, rowUnreadable } = poolScope();
    if (!resolvedPool.storeUnavailableFenced) {
      return false;
    }
    refusedReason = rowUnreadable ? CHAT_ROW_UNREADABLE_POOL_REFUSAL : ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL;
    return true;
  };
  /** The session's own model: the last resort. A call no person watches never
   *  runs on an account whose terms rule out background use. */
  const turnModel = (): { provider: string; model: string } | null => {
    const found = account();
    if (!found?.account.model) {
      return null;
    }
    if (!accountAllowsJob(found.account.provider, found.attended)) {
      refusedReason = `the account this agent runs on (${found.account.provider}) has terms that don't allow background use, so ${job.label} has no model. Add a routing rule for ${job.label} to choose one`;
      return null;
    }
    if (!accountAllowsJob(found.account.provider, found.attended, found.account.profileId)) {
      refusedReason = `the account this agent runs on (${found.account.provider}) has its "Unattended work" switch off, so ${job.label} has no model. Add a routing rule for ${job.label} to choose one`;
      return null;
    }
    return { provider: found.account.provider, model: found.account.model };
  };
  const fastPick = () => {
    const found = account();
    if (!found) {
      return null;
    }
    try {
      const scope = poolScope();
      const pick = resolveModelForJob({
        cfg: cfg(),
        agentId: ctx.agentId,
        scope: job.scope,
        need: "fast",
        account: found.account,
        attended: found.attended,
        pickOnly: true,
        resolvedPool: scope.resolvedPool,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
      });
      return pick?.ref && pick.needSource !== "session-model" ? chainOf(pick) : null;
    } catch {
      // No pick: the turn's own model below.
      return null;
    }
  };
  /** The decision model's refusal for this turn, for a job no model was left for. */
  const decisionRefusal = (): string | undefined => {
    if (job.judgement === false) {
      return undefined;
    }
    try {
      const scope = poolScope();
      const message = judgementTurnRefusal({
        cfg: ctx.config,
        agentDir: ctx.agentDir,
        ...(scope.poolId ? { poolId: scope.poolId } : {}),
      });
      return message ? `the decision model is refused for this turn: ${message.replace(/\.$/, "")}` : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    choose: () => {
      refusedReason = undefined;
      if (poolsUnreadable()) {
        return null;
      }
      return chooseHelperModel({
        // The router's answer for the job (`resolveModelForJob`), taken only
        // when the rule that chose it names the job's scope.
        ruleModel: () => {
          try {
            const scope = poolScope();
            const routed = resolveModelForJob({
              cfg: cfg(),
              agentId: ctx.agentId,
              scope: job.scope,
              need: "fast",
              resolvedPool: scope.resolvedPool,
              ...(scope.projectId ? { projectId: scope.projectId } : {}),
            });
            if (!routed?.ref || !routed.ruleId) {
              return null;
            }
            const ruleId = routed.ruleId;
            const rule = readRoutingTable().rules?.find((candidate) => candidate.id === ruleId);
            if (!rule || !ruleTargetsScope(rule.when, job.scope)) {
              return null;
            }
            if (
              job.judgement === false &&
              curatedJudgementModelIdsForProvider(routed.ref.provider).includes(routed.ref.model)
            ) {
              return null;
            }
            return { ...chainOf(routed), ruleId };
          } catch {
            return null;
          }
        },
        isJudgementModel: (provider, model) => curatedJudgementModelIdsForProvider(provider).includes(model),
        judgementTarget: () => {
          if (job.judgement === false) {
            return null;
          }
          const scope = poolScope();
          return resolveJudgementTarget({
            cfg: ctx.config,
            agentDir: ctx.agentDir,
            ...(scope.poolId ? { poolId: scope.poolId } : {}),
            // The job is being done now: with its decision model at rest it goes to a chat model and never asks again.
            forCall: true,
          });
        },
        // The fast pick on the job's own account (`fastestFor` through
        // resolveModelForJob; operator ruling), with the rest of that
        // account's fast chain for the chat route to fall through to. A pick
        // that fell back to the session's model is the step below.
        fastPick,
        sessionModel: turnModel,
      });
    },
    chooseChatFallback: () =>
      poolsUnreadable()
        ? null
        : chooseHelperModel({
            ruleModel: () => null,
            isJudgementModel: () => false,
            judgementTarget: () => null,
            fastPick,
            sessionModel: turnModel,
          }),
    noModelReason: () => refusedReason ?? decisionRefusal(),
  };
}
