/**
 * The I/O half of ranked context_search: the ranker's model, the two ranker
 * calls, the calling agent's attached tools, workspace roots and the drop log.
 *
 * A `*.runtime.ts` boundary, loaded with a dynamic import only when a ranked
 * search runs, so the judge service, the chat-completion transport and the
 * prompt-config reader stay out of every module that merely imports
 * context-search.ts (runtime/AGENTS.md, lazy loading).
 */

import { resolveDefaultModelForAgent } from "../agents/model-selection.js";
import { getPromptConfigCached } from "../agents/prompt-config/config.js";
import { resolveRoleHint } from "../agents/prompt-config/roles.js";
import { resolveRoute } from "../agents/routing/router.js";
import { completeSimpleText } from "../agents/simple-completion.js";
import { resolveToolVisibility } from "../agents/tools/policy/turn-visibility.js";
import { curatedJudgementModelIdsForProvider } from "../catalog/curated-models.js";
import { loadConfig, type EasyConfig } from "../config/config.js";
import { judge, resolveJudgementTarget } from "../judge/service.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { workspaceGet } from "../workspaces/manager.js";
import type { RankedSearchDeps, RankerRun } from "./context-search-ranked.js";
import {
  buildJudgeRequest,
  buildRankingPrompt,
  CHAT_RANKER_MAX_TOKENS,
  chooseRankerModel,
  parseRankingScores,
  RANKER_DEADLINE_MS,
  scoresFromJudgement,
  type KeyedCandidate,
  type RankerChoice,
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

async function runChatRanker(
  ctx: RankedSearchRuntimeContext,
  choice: RankerChoice,
  brief: string,
  keyed: readonly KeyedCandidate[],
): Promise<RankerRun> {
  const started = Date.now();
  const deadlineMs = RANKER_DEADLINE_MS.chat;
  let usage: { input: number; output: number } | undefined;
  try {
    const text = await withDeadline(
      completeSimpleText({
        message: buildRankingPrompt(brief, keyed),
        cfg: ctx.config ?? loadConfig(),
        agentId: ctx.agentId,
        agentDir: ctx.agentDir,
        modelRef: { provider: choice.provider, model: choice.model },
        maxTokens: CHAT_RANKER_MAX_TOKENS,
        timeoutMs: deadlineMs,
        throwOnProviderError: true,
        logLabel: "context_search ranker",
        onUsage: (reported) => {
          usage = reported;
        },
      }),
      deadlineMs + 500,
    );
    const latencyMs = Date.now() - started;
    const scores = parseRankingScores(text);
    if (!scores) {
      return {
        ok: false,
        reason: text ? "the ranker's answer could not be read" : "the ranker answered with nothing",
        latencyMs,
      };
    }
    return {
      ok: true,
      scores,
      model: choice.model,
      latencyMs,
      ...(usage ? { inputTokens: usage.input, outputTokens: usage.output } : {}),
    };
  } catch (error) {
    const latencyMs = Date.now() - started;
    return {
      ok: false,
      reason: latencyMs >= deadlineMs ? `the ranker did not answer within ${deadlineMs / 1000} s` : reasonOf(error),
      latencyMs,
    };
  }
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

async function workspaceRoots(workspaceIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const roots = new Map<string, string>();
  await Promise.all(
    workspaceIds.map(async (id) => {
      try {
        const workspace = await workspaceGet(id);
        if (workspace?.localPath) {
          // The host path: Fold's roots are mapped back to it (fromFoldPath),
          // so identifiers and the duplicate merge share one shape.
          roots.set(id, workspace.localPath);
        }
      } catch {
        // An unresolvable workspace only means its files are not merged.
      }
    }),
  );
  return roots;
}

/**
 * The Model Router scope the ranker's model is resolved under. An operator's
 * Advanced Routing rule for it ("Search ranking" in the rule editor) picks the
 * ranker's model; declared here the way the auto-titler declares
 * `auto-title`.
 */
export const SEARCH_RANKING_ROUTING_SCOPE = "search-ranking";

type RouteRef = { provider: string; model: string };

export function createRankedSearchDeps(ctx: RankedSearchRuntimeContext): RankedSearchDeps {
  const cfg = () => ctx.config ?? loadConfig();
  // One route answers both the rule step and the fast pick: the router tries
  // the operator's rules for this scope first and, with none matching, the
  // need tier (which leads with agents.defaults.modelPicks).
  const route = (): { source: string; primary?: RouteRef } => {
    try {
      const resolved = resolveRoute({
        cfg: cfg(),
        context: { agentId: ctx.agentId, scope: SEARCH_RANKING_ROUTING_SCOPE, need: "fast" },
      });
      return { source: resolved.source, ...(resolved.primary ? { primary: resolved.primary } : {}) };
    } catch {
      return { source: "none" };
    }
  };
  return {
    chooseRanker: () => {
      let resolved: ReturnType<typeof route> | undefined;
      const routed = () => (resolved ??= route());
      return chooseRankerModel({
        ruleModel: () => (routed().source === "rule" ? (routed().primary ?? null) : null),
        isJudgementModel: (provider, model) => curatedJudgementModelIdsForProvider(provider).includes(model),
        judgementTarget: () => resolveJudgementTarget({ cfg: ctx.config, agentDir: ctx.agentDir }),
        fastPick: () => (routed().source === "need" ? (routed().primary ?? null) : null),
        sessionModel: () => {
          if (ctx.modelProvider?.trim() && ctx.modelId?.trim()) {
            return { provider: ctx.modelProvider, model: ctx.modelId };
          }
          try {
            // A call with no turn behind it (the operator's tools invoke): the
            // model a turn of this agent would run on.
            return resolveDefaultModelForAgent({ cfg: cfg(), agentId: ctx.agentId }) ?? null;
          } catch {
            return null;
          }
        },
      });
    },
    runRanker: (choice, brief, keyed) =>
      choice.kind === "judgement"
        ? runJudgementRanker(ctx, choice, brief, keyed)
        : runChatRanker(ctx, choice, brief, keyed),
    attachedToolNames: () => attachedToolNames(ctx),
    workspaceRoots,
    log: (entry) => {
      log.info("ranked search", { ...entry, agentId: ctx.agentId });
    },
  };
}
