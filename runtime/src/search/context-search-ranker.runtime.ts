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

import { getPromptConfigCached } from "../agents/prompt-config/config.js";
import { resolveRoleHint } from "../agents/prompt-config/roles.js";
import { answerWithin, reasonOf, runHelperChatChain } from "../agents/routing/helper-chat.runtime.js";
import { judgementPin, type HelperChoice } from "../agents/routing/helper-model.js";
import {
  createHelperModelChooser,
  type HelperModelContext,
  withHelperPoolScope,
} from "../agents/routing/helper-model.runtime.js";
import { SEARCH_RANKING_ROUTING_SCOPE } from "../agents/routing/needs.js";
import { resolveToolVisibility } from "../agents/tools/policy/turn-visibility.js";
import { judge } from "../judge/service.js";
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
  parseRankingScores,
  RANKER_DEADLINE_MS,
  scoresFromJudgement,
  type KeyedCandidate,
} from "./context-search-rankers.js";
import { recordSessionSearchedRepos } from "./searched-repos-record.runtime.js";

const log = createSubsystemLogger("context-search");

/** The calling agent and its turn, as every helper job reads them. */
export type RankedSearchRuntimeContext = HelperModelContext & { workspaceDir?: string };

async function runJudgementRanker(
  ctx: RankedSearchRuntimeContext,
  choice: HelperChoice,
  brief: string,
  keyed: readonly KeyedCandidate[],
): Promise<RankerRun> {
  const now = ctx.now ?? Date.now;
  const started = now();
  const deadlineMs = RANKER_DEADLINE_MS.judgement;
  try {
    const { state, questions } = buildJudgeRequest(brief, keyed);
    // The ranking call pays from the pool of the chat it ranks for (its scope's, else the context's).
    const result = await answerWithin(
      withHelperPoolScope(ctx, () =>
        judge({
          state,
          questions,
          ...judgementPin(choice),
          cfg: ctx.config,
          agentDir: ctx.agentDir,
          deadlineMs,
        }),
      ),
      deadlineMs + 500,
      "the ranker",
    );
    return {
      ok: true,
      scores: scoresFromJudgement(result),
      model: result.model,
      latencyMs: result.latencyMs,
      ...(result.usage ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } : {}),
    };
  } catch (error) {
    return { ok: false, reason: reasonOf(error, "the ranker failed"), latencyMs: now() - started };
  }
}

/** The chat ranker: one prompt through the shared chat route, which walks the
 *  routed chain within the ranker's deadline (#841). */
async function runChatRanker(
  ctx: RankedSearchRuntimeContext,
  choice: HelperChoice,
  brief: string,
  keyed: readonly KeyedCandidate[],
): Promise<RankerRun> {
  const run = await runHelperChatChain(ctx, choice, {
    message: buildRankingPrompt(brief, keyed),
    read: parseRankingScores,
    deadlineMs: RANKER_DEADLINE_MS.chat,
    nextEntryReserveMs: CHAT_RANKER_NEXT_ENTRY_RESERVE_MS,
    maxTokens: chatRankerMaxTokens, // secret-scan-ok: a token budget
    noun: "the ranker",
    logLabel: "context_search ranker",
  });
  if (!run.ok) {
    return run;
  }
  const { ok, value, ...rest } = run;
  return { ok, scores: value, ...rest };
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
export { SEARCH_RANKING_ROUTING_SCOPE, recordSessionSearchedRepos };

export function createRankedSearchDeps(ctx: RankedSearchRuntimeContext): RankedSearchDeps {
  const chooser = createHelperModelChooser(ctx, { scope: SEARCH_RANKING_ROUTING_SCOPE, label: "search ranking" });
  return {
    chooseRanker: chooser.choose,
    noRankerReason: chooser.noModelReason,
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
    recordSearchedRepos: (repos) =>
      recordSessionSearchedRepos({ agentId: ctx.agentId, sessionKey: ctx.sessionKey }, repos),
    log: (entry) => {
      log.info("ranked search", { ...entry, agentId: ctx.agentId });
    },
  };
}
