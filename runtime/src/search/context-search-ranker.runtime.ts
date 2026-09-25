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

import { modelKey } from "../agents/model-key.js";
import { needChainEntries } from "../agents/model-picks.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection.js";
import { getPromptConfigCached } from "../agents/prompt-config/config.js";
import { resolveRoleHint } from "../agents/prompt-config/roles.js";
import { resolveRoute } from "../agents/routing/router.js";
import { readRoutingTable } from "../agents/routing/store.js";
import { completeSimpleText } from "../agents/simple-completion.js";
import { resolveToolVisibility } from "../agents/tools/policy/turn-visibility.js";
import { isChainEntryThinkingLevel, splitTrailingThinkingLevel } from "../canon/chain-entry.js";
import { curatedEffortSpec, curatedJudgementModelIdsForProvider, pickEffort } from "../catalog/curated-models.js";
import { loadConfig, type EasyConfig } from "../config/config.js";
import type { RoutingPredicate } from "../config/types.model-routing.js";
import { judge, resolveJudgementTarget } from "../judge/service.js";
import { listMemorySystems } from "../knowledge/memory-systems.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { workspaceGet } from "../workspaces/manager.js";
import type { IndexedWorkspace, RankedSearchDeps, RankerRun } from "./context-search-ranked.js";
import {
  buildJudgeRequest,
  buildRankingPrompt,
  CHAT_RANKER_NEXT_ENTRY_MIN_MS,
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
  config?: EasyConfig;
  agentDir?: string;
  /** The provider and model serving the calling agent's current turn. */
  modelProvider?: string;
  modelId?: string;
};

function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim() || "the ranker failed";
}

/** A hard stop a little past the ranker's own deadline, in case a transport
 *  ignores its abort signal. */
async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the ranker did not answer within ${(ms / 1000).toFixed(1)} s`)), ms);
  });
  try {
    return await Promise.race([promise, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

async function runJudgementRanker(
  ctx: RankedSearchRuntimeContext,
  choice: RankerChoice,
  brief: string,
  keyed: readonly KeyedCandidate[],
): Promise<RankerRun> {
  const started = Date.now();
  const deadlineMs = RANKER_DEADLINE_MS.judgement;
  try {
    const { state, questions } = buildJudgeRequest(brief, keyed);
    const result = await withDeadline(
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
    return { ok: false, reason: reasonOf(error), latencyMs: Date.now() - started };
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
 * reasoning-only answer, an unreadable one, a provider error) hands over to
 * the next, but only while at least `CHAT_RANKER_NEXT_ENTRY_MIN_MS` of the one
 * deadline is left (#841). Each entry gets the token budget its level needs.
 * Every entry that failed is returned with its reason, for the drop log.
 */
async function runChatRanker(
  ctx: RankedSearchRuntimeContext,
  choice: RankerChoice,
  brief: string,
  keyed: readonly KeyedCandidate[],
): Promise<RankerRun> {
  const started = Date.now();
  const deadlineMs = RANKER_DEADLINE_MS.chat;
  const message = buildRankingPrompt(brief, keyed);
  const chain: RankerEntry[] = [
    { provider: choice.provider, model: choice.model, ...(choice.level ? { level: choice.level } : {}) },
    ...(choice.next ?? []),
  ];
  const attempts: RankerAttempt[] = [];
  for (const [index, entry] of chain.entries()) {
    const remainingMs = deadlineMs - (Date.now() - started);
    if (index > 0 && remainingMs < CHAT_RANKER_NEXT_ENTRY_MIN_MS) {
      break;
    }
    // The entry's own level; with none, the catalogue's quickest setting for
    // the model (`pickEffort`, the rule a pick by need runs at).
    const level = entry.level ?? pickedEffort(entry);
    const tried: RankerEntry = { provider: entry.provider, model: entry.model, ...(level ? { level } : {}) };
    let usage: { input: number; output: number } | undefined;
    let reason: string;
    try {
      const text = await withDeadline(
        completeSimpleText({
          message,
          cfg: ctx.config ?? loadConfig(),
          agentId: ctx.agentId,
          agentDir: ctx.agentDir,
          modelRef: { provider: entry.provider, model: entry.model },
          ...(level && isChainEntryThinkingLevel(level) ? { thinking: level } : {}),
          maxTokens: chatRankerMaxTokens(level),
          timeoutMs: remainingMs,
          throwOnProviderError: true,
          logLabel: "context_search ranker",
          onUsage: (reported) => {
            usage = reported;
          },
        }),
        remainingMs + 500,
      );
      const scores = parseRankingScores(text);
      if (scores) {
        return {
          ok: true,
          scores,
          ...tried,
          latencyMs: Date.now() - started,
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
        Date.now() - started >= deadlineMs
          ? `the ranker did not answer within ${deadlineMs / 1000} s`
          : reasonOf(error);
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
    latencyMs: Date.now() - started,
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
            // What the search indexer writes after the file's path
            // (search-indexer `sources/plugin-db.ts`).
            header: [workspace.name, workspace.slug, workspace.description].filter(
              (line): line is string => typeof line === "string" && line.trim() !== "",
            ),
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
 * ranker's model; declared here the way the auto-titler declares
 * `auto-title`.
 */
export const SEARCH_RANKING_ROUTING_SCOPE = "search-ranking";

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

/** `provider/model` as a reference, or null when it has no provider. */
function splitRef(ref: string): { provider: string; model: string } | null {
  const slash = ref.indexOf("/");
  return slash > 0 && slash < ref.length - 1 ? { provider: ref.slice(0, slash), model: ref.slice(slash + 1) } : null;
}

export function createRankedSearchDeps(ctx: RankedSearchRuntimeContext): RankedSearchDeps {
  const cfg = () => ctx.config ?? loadConfig();
  /** The model the calling turn runs on; with no turn behind the call (the
   *  operator's tools invoke), the model a turn of this agent would run on. */
  const turnModel = (): RouteRef | null => {
    if (ctx.modelProvider?.trim() && ctx.modelId?.trim()) {
      return { provider: ctx.modelProvider.trim(), model: ctx.modelId.trim() };
    }
    try {
      return resolveDefaultModelForAgent({ cfg: cfg(), agentId: ctx.agentId }) ?? null;
    } catch {
      return null;
    }
  };
  return {
    chooseRanker: () =>
      chooseRankerModel({
        ruleModel: () => {
          try {
            // The job's own context, as `resolveModelForJob` asks it; read
            // whole here, because only the route says which rule matched.
            const route = resolveRoute({
              cfg: cfg(),
              context: { agentId: ctx.agentId, scope: SEARCH_RANKING_ROUTING_SCOPE, need: "fast" },
            });
            if (route.source !== "rule" || !route.primary || !route.matchedRuleId) {
              return null;
            }
            const ruleId = route.matchedRuleId;
            const rule = readRoutingTable().rules?.find((candidate) => candidate.id === ruleId);
            if (!rule || !ruleTargetsScope(rule.when, SEARCH_RANKING_ROUTING_SCOPE)) {
              return null;
            }
            // The rule's compiled chain, each entry with the level it carries.
            const withLevel = (ref: { provider: string; model: string }): RankerEntry => {
              const level = route.thinking?.[modelKey(ref.provider, ref.model)];
              return { provider: ref.provider, model: ref.model, ...(level ? { level } : {}) };
            };
            const next = route.fallbacks.flatMap((raw) => {
              const ref = splitRef(raw);
              return ref ? [withLevel(ref)] : [];
            });
            return { ...withLevel(route.primary), ruleId, ...(next.length > 0 ? { next } : {}) };
          } catch {
            return null;
          }
        },
        isJudgementModel: (provider, model) => curatedJudgementModelIdsForProvider(provider).includes(model),
        judgementTarget: () => resolveJudgementTarget({ cfg: ctx.config, agentDir: ctx.agentDir }),
        // The need tier's fast chain for the turn's own provider (operator
        // ruling): `needChainEntries` asked about that one provider, where the
        // operator's modelPicks entry counts only when it names that provider.
        // Each entry keeps its level; the ones after the first are what the
        // chat ranker falls through to.
        fastPick: () => {
          const provider = turnModel()?.provider;
          if (!provider) {
            return null;
          }
          try {
            const chain = needChainEntries({ cfg: cfg(), need: "fast", orderedProviders: [provider] }).flatMap(
              (raw): RankerEntry[] => {
                const { ref, thinking } = splitTrailingThinkingLevel(raw);
                const parsed = splitRef(ref);
                return parsed && parsed.provider === provider
                  ? [{ ...parsed, ...(thinking ? { level: thinking } : {}) }]
                  : [];
              },
            );
            const [first, ...next] = chain;
            return first ? { ...first, ...(next.length > 0 ? { next } : {}) } : null;
          } catch {
            // No pick: the turn's own model below.
            return null;
          }
        },
        sessionModel: turnModel,
      }),
    runRanker: (choice, brief, keyed) =>
      choice.kind === "judgement"
        ? runJudgementRanker(ctx, choice, brief, keyed)
        : runChatRanker(ctx, choice, brief, keyed),
    attachedToolNames: () => attachedToolNames(ctx),
    workspaces: indexedWorkspaces,
    memorySpaceRoots,
    log: (entry) => {
      log.info("ranked search", { ...entry, agentId: ctx.agentId });
    },
  };
}
