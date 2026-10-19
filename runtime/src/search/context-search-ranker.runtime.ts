/**
 * The I/O half of ranked context_search: the ranker's model, the two ranker
 * calls, the calling agent's attached tools, the workspaces and Memory Spaces
 * the candidates live in, and the drop log.
 *
 * A `*.runtime.ts` boundary, loaded with a dynamic import only when a ranked
 * search runs, so the judge service, the chat-completion transport and the
 * prompt-config reader stay out of every module that merely imports
 * context-search.ts (runtime/AGENTS.md, lazy loading).
 */

import { accountAllowsJob } from "../agents/model-picks.js";
import {
  type JobAccount,
  jobAccount,
  type JobModel,
  type JobModelEntry,
  resolveModelForJob,
} from "../agents/model-selection.js";
import { getPromptConfigCached } from "../agents/prompt-config/config.js";
import { resolveRoleHint } from "../agents/prompt-config/roles.js";
import { SEARCH_RANKING_ROUTING_SCOPE } from "../agents/routing/needs.js";
import { readRoutingTable } from "../agents/routing/store.js";
import { completeSimpleText } from "../agents/simple-completion.js";
import { resolveToolVisibility } from "../agents/tools/policy/turn-visibility.js";
import { isChainEntryThinkingLevel } from "../canon/chain-entry.js";
import { curatedEffortSpec, curatedJudgementModelIdsForProvider, pickEffort } from "../catalog/curated-models.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import type { RoutingPredicate } from "../config/types.model-routing.js";
import { TimeoutError, withTimeout } from "../infra/timeout.js";
import { judge, resolveJudgementTarget } from "../judge/service.js";
import { listMemorySystems } from "../knowledge/memory-systems.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { loadSessionMetaPoint } from "../sessions/session-files.js";
import { workspaceGet } from "../workspaces/manager.js";
import { indexedWorkspaceHeader } from "./context-search-candidates.js";
import { takeExplanations } from "./context-search-explained.js";
import type { IndexedWorkspace, RankedSearchDeps, RankerRun } from "./context-search-ranked.js";
import {
  buildJudgeRequest,
  buildRankingPrompt,
  CHAT_RANKER_NEXT_ENTRY_RESERVE_MS,
  chatRankerMaxTokens,
  chooseRankerModel,
  parseRankingScores,
  RANKER_DEADLINE_MS,
  rankerEntryName,
  scoresFromJudgement,
  type KeyedCandidate,
  type RankerAttempt,
  type RankerChoice,
  type RankerEntry,
} from "./context-search-rankers.js";

const log = createSubsystemLogger("context-search");

export type RankedSearchRuntimeContext = {
  agentId: string;
  workspaceDir?: string;
  sessionKey?: string;
  config?: PlayerOneConfig;
  agentDir?: string;
  /** The provider and model serving the calling agent's current turn. */
  modelProvider?: string;
  modelId?: string;
  /** The clock the rankers' deadlines and latencies read, in milliseconds;
   *  `Date.now` unless a caller fixes it. */
  now?: () => number;
};

function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim() || "the ranker failed";
}

/** Milliseconds as the failure reasons say them: `7 s`, `2.5 s`. */
function seconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(1))} s`;
}

/**
 * A hard stop at `ms`, in case a transport ignores its own deadline: it stops
 * waiting for the request already running and fails with the reason the ranking
 * failure shows ("the ranker did not answer within 7 s").
 */
async function answerWithin<T>(pending: Promise<T>, ms: number): Promise<T> {
  try {
    return await withTimeout(() => pending, { timeoutMs: ms, label: "the ranker" });
  } catch (error) {
    if (TimeoutError.is(error)) {
      throw new Error(`the ranker did not answer within ${seconds(ms)}`, { cause: error });
    }
    throw error;
  }
}

async function runJudgementRanker(
  ctx: RankedSearchRuntimeContext,
  choice: RankerChoice,
  brief: string,
  keyed: readonly KeyedCandidate[],
): Promise<RankerRun> {
  const now = ctx.now ?? Date.now;
  const started = now();
  const deadlineMs = RANKER_DEADLINE_MS.judgement;
  try {
    const { state, questions } = buildJudgeRequest(brief, keyed);
    const result = await answerWithin(
      judge({
        state,
        questions,
        model: `${choice.provider}/${choice.model}`,
        cfg: ctx.config,
        agentDir: ctx.agentDir,
        deadlineMs,
      }),
      deadlineMs + 500,
    );
    return {
      ok: true,
      scores: scoresFromJudgement(result),
      model: result.model,
      latencyMs: result.latencyMs,
      ...(result.usage ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } : {}),
    };
  } catch (error) {
    return { ok: false, reason: reasonOf(error), latencyMs: now() - started };
  }
}

/** The level `pickEffort` runs a catalogued model at; none for a model the
 *  catalogue does not grade, which then runs at its provider's default. */
function pickedEffort(entry: RankerEntry): string | undefined {
  const spec = curatedEffortSpec(entry.provider, entry.model);
  return spec ? pickEffort(spec) : undefined;
}

/**
 * The chat ranker walks the routed chain: an entry that fails (an empty or
 * reasoning-only answer, an unreadable one, a provider error, a timeout) hands
 * over to the next. An entry with a next one gets what is left of the one
 * deadline less `CHAT_RANKER_NEXT_ENTRY_RESERVE_MS`, so its timeout still
 * leaves the next time to answer; the last entry gets whatever remains, and an
 * entry the reserve leaves no time for is passed over (#841). Each entry gets
 * the token budget its level needs. Every entry that failed is returned with
 * its reason, for the drop log.
 */
async function runChatRanker(
  ctx: RankedSearchRuntimeContext,
  choice: RankerChoice,
  brief: string,
  keyed: readonly KeyedCandidate[],
): Promise<RankerRun> {
  const now = ctx.now ?? Date.now;
  const started = now();
  const deadlineMs = RANKER_DEADLINE_MS.chat;
  const message = buildRankingPrompt(brief, keyed);
  const chain: RankerEntry[] = [
    { provider: choice.provider, model: choice.model, ...(choice.level ? { level: choice.level } : {}) },
    ...(choice.next ?? []),
  ];
  const attempts: RankerAttempt[] = [];
  for (const [index, entry] of chain.entries()) {
    const isLast = index === chain.length - 1;
    const remainingMs = deadlineMs - (now() - started);
    const budgetMs = isLast ? remainingMs : remainingMs - CHAT_RANKER_NEXT_ENTRY_RESERVE_MS;
    if (budgetMs <= 0) {
      continue;
    }
    // The entry's own level; with none, the catalogue's quickest setting for
    // the model (`pickEffort`, the rule a pick by need runs at).
    const level = entry.level ?? pickedEffort(entry);
    const tried: RankerEntry = { provider: entry.provider, model: entry.model, ...(level ? { level } : {}) };
    let usage: { input: number; output: number } | undefined;
    let reason: string;
    const entryStarted = now();
    try {
      const text = await answerWithin(
        completeSimpleText({
          message,
          cfg: ctx.config ?? loadConfig(),
          agentId: ctx.agentId,
          agentDir: ctx.agentDir,
          modelRef: { provider: entry.provider, model: entry.model },
          ...(level && isChainEntryThinkingLevel(level) ? { thinking: level } : {}),
          maxTokens: chatRankerMaxTokens(level),
          timeoutMs: budgetMs,
          throwOnProviderError: true,
          logLabel: "context_search ranker",
          onUsage: (reported) => {
            usage = reported;
          },
        }),
        // A hard stop in case the transport ignores its abort signal: a
        // little past the budget for the last entry, and on it for an entry
        // with a next one, whose reserve is the next entry's.
        isLast ? budgetMs + 500 : budgetMs,
      );
      const scores = parseRankingScores(text);
      if (scores) {
        return {
          ok: true,
          scores,
          ...tried,
          latencyMs: now() - started,
          ...(usage ? { inputTokens: usage.input, outputTokens: usage.output } : {}),
          ...(attempts.length > 0 ? { attempts } : {}),
        };
      }
      // No text but tokens spent: the model reasoned and never answered.
      reason = text
        ? "the ranker's answer could not be read"
        : usage && usage.output > 0
          ? "the ranker model returned only reasoning"
          : "the ranker answered with nothing";
    } catch (error) {
      reason =
        now() - entryStarted >= budgetMs ? `the ranker did not answer within ${seconds(budgetMs)}` : reasonOf(error);
    }
    attempts.push({ ...tried, reason });
  }
  const last = attempts[attempts.length - 1];
  return {
    ok: false,
    // Named when the chain had more than one entry, so the reason says which
    // entry the ranker gave up on.
    reason:
      chain.length > 1 && last ? `${last.reason} (${rankerEntryName(last)})` : (last?.reason ?? "the ranker failed"),
    latencyMs: now() - started,
    attempts,
  };
}

/**
 * Tools already attached to the calling agent this turn: its force-loaded
 * kernel plus the session's own `tools_load` loads, from the same resolver
 * the prompt builder uses. Anything else needs `tools_load` first. Null when
 * the session is unknown or the read fails, and then no row is marked.
 */
async function attachedToolNames(ctx: RankedSearchRuntimeContext): Promise<ReadonlySet<string> | null> {
  if (!ctx.workspaceDir || !ctx.sessionKey) {
    return null;
  }
  try {
    const promptConfig = await getPromptConfigCached(ctx.workspaceDir, resolveRoleHint(ctx.agentId));
    const visibility = resolveToolVisibility(promptConfig, ctx.agentId, ctx.sessionKey, false);
    return new Set(visibility.forceLoaded.map((tool) => tool.name));
  } catch {
    return null;
  }
}

async function indexedWorkspaces(workspaceIds: readonly string[]): Promise<ReadonlyMap<string, IndexedWorkspace>> {
  const workspaces = new Map<string, IndexedWorkspace>();
  await Promise.all(
    workspaceIds.map(async (id) => {
      try {
        const workspace = await workspaceGet(id);
        if (workspace) {
          workspaces.set(id, {
            // The host path: Fold's roots are mapped back to it (fromFoldPath),
            // so identifiers and the duplicate merge share one shape.
            ...(workspace.localPath ? { root: workspace.localPath } : {}),
            header: indexedWorkspaceHeader(workspace),
          });
        }
      } catch {
        // An unresolvable workspace only means its files are not merged.
      }
    }),
  );
  return workspaces;
}

/** Local system roots of the Memory Spaces here; none when they cannot be read. */
function memorySpaceRoots(): readonly string[] {
  try {
    return listMemorySystems().map((system) => system.system_root);
  } catch {
    return [];
  }
}

/**
 * The Model Router scope the ranker's model is resolved under. An operator's
 * Advanced Routing rule for it ("Search ranking" in the rule editor) picks the
 * ranker's model. It is declared in routing/needs.ts, whose default rules give
 * it the fast need, and re-exported here for the ranker's callers.
 */
export { SEARCH_RANKING_ROUTING_SCOPE };

type RouteRef = { provider: string; model: string };

/**
 * Whether a rule's conditions name the ranker's scope themselves: a `scope`
 * condition equal to it, or listing it. A rule that only happens to match the
 * ranker's run (every run of one agent, say) is that agent's chat model, not
 * a ranker choice (#841: an agent's general rule sent its searches to its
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

/** A job's model and the rest of its chain, as the ranker's entries. */
function chainOf(job: JobModel): RankerEntry & { next?: readonly RankerEntry[] } {
  const entry = ({ ref, thinking }: JobModelEntry): RankerEntry => ({
    provider: ref.provider,
    model: ref.model,
    ...(thinking ? { level: thinking } : {}),
  });
  const next = (job.fallbacks ?? []).map(entry);
  return { ...entry(job), ...(next.length > 0 ? { next } : {}) };
}

export function createRankedSearchDeps(ctx: RankedSearchRuntimeContext): RankedSearchDeps {
  const cfg = () => ctx.config ?? loadConfig();
  /** The job's account (`jobAccount`): the model the calling turn runs on,
   *  attended; with no turn behind the call (the operator's tools invoke),
   *  the model a turn of this agent would run on, unattended. */
  const account = (): JobAccount | undefined => {
    try {
      return jobAccount({
        cfg: cfg(),
        agentId: ctx.agentId,
        ...(ctx.modelProvider?.trim() && ctx.modelId?.trim()
          ? { turn: { provider: ctx.modelProvider.trim(), model: ctx.modelId.trim() } }
          : {}),
      });
    } catch {
      return undefined;
    }
  };
  /** Why no ranker was chosen, when the account's terms are the reason. */
  let refusedReason: string | undefined;
  /** The session's own model: the last resort. A call no person watches never
   *  runs on an account whose terms rule out background use. */
  const turnModel = (): RouteRef | null => {
    const job = account();
    if (!job?.account.model) {
      return null;
    }
    if (!accountAllowsJob(job.account.provider, job.attended)) {
      refusedReason = `the account this agent runs on (${job.account.provider}) has terms that don't allow background use, so search ranking has no model. Add a routing rule for search ranking to choose one`;
      return null;
    }
    return { provider: job.account.provider, model: job.account.model };
  };
  return {
    chooseRanker: () => {
      refusedReason = undefined;
      return chooseRankerModel({
        // The router's answer for the job (`resolveModelForJob`), taken only
        // when the rule that chose it names the search-ranking scope.
        ruleModel: () => {
          try {
            const job = resolveModelForJob({
              cfg: cfg(),
              agentId: ctx.agentId,
              scope: SEARCH_RANKING_ROUTING_SCOPE,
              need: "fast",
            });
            if (!job?.ref || !job.ruleId) {
              return null;
            }
            const ruleId = job.ruleId;
            const rule = readRoutingTable().rules?.find((candidate) => candidate.id === ruleId);
            return rule && ruleTargetsScope(rule.when, SEARCH_RANKING_ROUTING_SCOPE)
              ? { ...chainOf(job), ruleId }
              : null;
          } catch {
            return null;
          }
        },
        isJudgementModel: (provider, model) => curatedJudgementModelIdsForProvider(provider).includes(model),
        judgementTarget: () => resolveJudgementTarget({ cfg: ctx.config, agentDir: ctx.agentDir }),
        // The fast pick on the job's own account (`fastestFor` through
        // resolveModelForJob; operator ruling), with the rest of that
        // account's fast chain for the chat ranker to fall through to. A pick
        // that fell back to the session's model is the step below.
        fastPick: () => {
          const job = account();
          if (!job) {
            return null;
          }
          try {
            const pick = resolveModelForJob({
              cfg: cfg(),
              agentId: ctx.agentId,
              scope: SEARCH_RANKING_ROUTING_SCOPE,
              need: "fast",
              account: job.account,
              attended: job.attended,
              pickOnly: true,
            });
            return pick?.ref && pick.needSource !== "session-model" ? chainOf(pick) : null;
          } catch {
            // No pick: the turn's own model below.
            return null;
          }
        },
        sessionModel: turnModel,
      });
    },
    noRankerReason: () => refusedReason,
    runRanker: (choice, brief, keyed) =>
      choice.kind === "judgement"
        ? runJudgementRanker(ctx, choice, brief, keyed)
        : runChatRanker(ctx, choice, brief, keyed),
    attachedToolNames: () => attachedToolNames(ctx),
    workspaces: indexedWorkspaces,
    memorySpaceRoots,
    // Once per session and again after each compaction: the count is one row
    // read of the session's own entry, never the transcript.
    explanations: (keys) =>
      takeExplanations(
        ctx.sessionKey,
        () => {
          try {
            return loadSessionMetaPoint(ctx.sessionKey ?? "", ctx.agentId)?.compactionCount ?? 0;
          } catch {
            return undefined;
          }
        },
        keys,
      ),
    log: (entry) => {
      log.info("ranked search", { ...entry, agentId: ctx.agentId });
    },
  };
}
