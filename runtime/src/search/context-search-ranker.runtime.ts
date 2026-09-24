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
import { completeSimpleText } from "../agents/simple-completion.js";
import { resolveToolVisibility } from "../agents/tools/policy/turn-visibility.js";
import { toFoldPath } from "../canon/paths.js";
import { cheapestCuratedChatModelForProvider } from "../catalog/curated-models.js";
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
  /** The provider serving the calling agent's current turn. */
  modelProvider?: string;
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

async function workspaceFoldRoots(workspaceIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const roots = new Map<string, string>();
  await Promise.all(
    workspaceIds.map(async (id) => {
      try {
        const workspace = await workspaceGet(id);
        if (workspace?.localPath) {
          // Fold's path space, where Fold's roots already are (canon/paths.ts).
          roots.set(id, toFoldPath(workspace.localPath));
        }
      } catch {
        // An unresolvable workspace only means its files are not merged.
      }
    }),
  );
  return roots;
}

export function createRankedSearchDeps(ctx: RankedSearchRuntimeContext): RankedSearchDeps {
  return {
    chooseRanker: () =>
      chooseRankerModel({
        judgementTarget: () => resolveJudgementTarget({ cfg: ctx.config, agentDir: ctx.agentDir }),
        agentProviders: () => {
          const providers = ctx.modelProvider?.trim() ? [ctx.modelProvider] : [];
          try {
            const fallback = resolveDefaultModelForAgent({ cfg: ctx.config ?? loadConfig(), agentId: ctx.agentId });
            if (fallback?.provider) {
              providers.push(fallback.provider);
            }
          } catch {
            // No configured default: the serving provider is all there is.
          }
          return [...new Set(providers)];
        },
        cheapestChatModel: cheapestCuratedChatModelForProvider,
      }),
    runRanker: (choice, brief, keyed) =>
      choice.kind === "judgement"
        ? runJudgementRanker(ctx, choice, brief, keyed)
        : runChatRanker(ctx, choice, brief, keyed),
    attachedToolNames: () => attachedToolNames(ctx),
    workspaceFoldRoots,
    log: (entry) => {
      log.info("ranked search", { ...entry, agentId: ctx.agentId });
    },
  };
}
