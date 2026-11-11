/**
 * The placement service (private-repo/1p/plans/teams/PLAN.md, "Placing
 * work"): given a brief, the project's teams and who is asking, it chooses the
 * agent that should do the work, for any part of Player One that needs work
 * placed. `teammate` start is its first caller.
 *
 * The model is chosen as every helper job's is (`createHelperModelChooser`,
 * under the routing scope "team-placement"): an operator rule for the scope,
 * else the connected decision model, asked through `judge()`, else the fast
 * chat pick or the turn's own model, asked with one prompt through
 * `runHelperChatChain`. Search ranking takes its model the same way. With no
 * clear fit, no one to consider, or no model that answered, the work goes to
 * General, when General is in the project and is not the caller; otherwise no
 * one is chosen. Placement never widens the search by itself: the scope says
 * what the caller could ask for instead.
 *
 * A `*.runtime.ts` boundary, loaded with a dynamic import only when work is
 * placed, so the router, the judge service and the chat route stay out of
 * every module that merely imports the teammate tool (runtime/AGENTS.md).
 */

import { resolveA2aExecution } from "../../a2a/dispatch/remote-execution.js";
import { getAgentRegistryRecord } from "../../agents/agent-registry.js";
import { answerWithin, reasonOf, runHelperChatChain } from "../../agents/routing/helper-chat.runtime.js";
import { chatBudgetForLevel, type HelperChoice, type HelperKind } from "../../agents/routing/helper-model.js";
import {
  createHelperModelChooser,
  type HelperModelChooser,
  type HelperModelContext,
} from "../../agents/routing/helper-model.runtime.js";
import { TEAM_PLACEMENT_ROUTING_SCOPE } from "../../agents/routing/needs.js";
import { loadConfig } from "../../config/config.js";
import { judge } from "../../judge/service.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseRankingScores, scoresFromJudgement } from "../../search/context-search-rankers.js";
import { liveTeamAgentFacts, teamMemberAgentRefusal } from "../eligibility.js";
import {
  keyPlacementCandidates,
  PLACEMENT_FALLBACK_AGENT_ID,
  placementBriefText,
  placementChatPrompt,
  placementChoiceOf,
  placementJudgeRequest,
  placementVerdict,
  type KeyedPlacementCandidate,
  type PlacementAgentCard,
} from "./decide.js";
import { placementScope, placementUnreadMessage } from "./scope.js";
import type {
  PlacementAnswer,
  PlacementChoice,
  PlacementFallbackReason,
  PlacementOutcome,
  PlacementRequest,
  PlacementScope,
} from "./types.js";

const log = createSubsystemLogger("teams/placement");

/** The job's name in the operator's sentences and the failure reasons. */
const PLACEMENT_JOB = { scope: TEAM_PLACEMENT_ROUTING_SCOPE, label: "team placement" } as const;

/**
 * Each route's whole answer, retries included. A start waits on it, so it is
 * short; a chat model writes its answer, so it gets longer.
 */
export const PLACEMENT_DEADLINE_MS: Record<HelperKind, number> = { judgement: 8_000, chat: 20_000 };
/** What a chat chain entry with a next one leaves of the deadline for its successor. */
const CHAT_NEXT_ENTRY_RESERVE_MS = 6_000;
/** The chat answer is a short JSON object; a level that thinks gets twice the room. */
const CHAT_MAX_TOKENS = 1_500;

/** What placement knows of one agent: whether it may be chosen at all, and its card. */
export type PlacementAgent = { choosable: boolean; card: PlacementAgentCard };

export type PlacementDeps = {
  chooser: (ctx: HelperModelContext) => HelperModelChooser;
  judge: typeof judge;
  runChat: typeof runHelperChatChain;
  /** The reader of agents for one call. */
  agents: (ctx: HelperModelContext) => (agentId: string) => PlacementAgent;
};

/**
 * May placement choose this agent: one a team may hold (registered, not a
 * system, sandboxed or customer-facing agent: `teams/eligibility.ts`), that
 * runs here. Its card is its name and, for `any`, its profile as `agents_list`
 * shows it.
 */
function liveAgents(ctx: HelperModelContext): (agentId: string) => PlacementAgent {
  const facts = liveTeamAgentFacts();
  const cfg = ctx.config ?? loadConfig();
  return (agentId) => {
    const choosable = teamMemberAgentRefusal(agentId, facts) === null && resolveA2aExecution(agentId).kind === "local";
    const record = choosable ? getAgentRegistryRecord(cfg, agentId) : null;
    if (!record) {
      return { choosable, card: {} };
    }
    const strengths = record.profile?.strengths?.trim();
    const description = record.profile?.description?.trim();
    const profile = [
      record.role ? `Role: ${record.role}.` : undefined,
      record.domain ? `Domain: ${record.domain}.` : undefined,
      strengths ? `Strengths: ${strengths}` : undefined,
      description && description !== strengths ? `Description: ${description}` : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    return { choosable, card: { name: record.name, ...(profile ? { profile } : {}) } };
  };
}

const PRODUCTION: PlacementDeps = {
  chooser: (ctx) => createHelperModelChooser(ctx, PLACEMENT_JOB),
  judge,
  runChat: runHelperChatChain,
  agents: liveAgents,
};

type Asked = { ok: true; scores: ReadonlyMap<string, number>; model: string } | { ok: false; reason: string };

async function askDecisionModel(
  deps: PlacementDeps,
  ctx: HelperModelContext,
  choice: HelperChoice,
  brief: string,
  keyed: readonly KeyedPlacementCandidate[],
): Promise<Asked> {
  const deadlineMs = PLACEMENT_DEADLINE_MS.judgement;
  try {
    const result = await answerWithin(
      deps.judge({
        ...placementJudgeRequest(brief, keyed),
        model: `${choice.provider}/${choice.model}`,
        cfg: ctx.config,
        agentDir: ctx.agentDir,
        deadlineMs,
      }),
      deadlineMs + 500,
      PLACEMENT_JOB.label,
    );
    return { ok: true, scores: scoresFromJudgement(result), model: `${result.provider}/${result.model}` };
  } catch (error) {
    return { ok: false, reason: reasonOf(error, "the decision model failed") };
  }
}

async function askChatModel(
  deps: PlacementDeps,
  ctx: HelperModelContext,
  choice: HelperChoice,
  brief: string,
  keyed: readonly KeyedPlacementCandidate[],
): Promise<Asked> {
  const run = await deps.runChat(ctx, choice, {
    message: placementChatPrompt(brief, keyed),
    read: parseRankingScores,
    deadlineMs: PLACEMENT_DEADLINE_MS.chat,
    nextEntryReserveMs: CHAT_NEXT_ENTRY_RESERVE_MS,
    maxTokens: (level) => chatBudgetForLevel(CHAT_MAX_TOKENS, level), // secret-scan-ok: a token budget
    noun: PLACEMENT_JOB.label,
    logLabel: PLACEMENT_JOB.label,
  });
  return run.ok
    ? { ok: true, scores: run.value, model: `${run.provider}/${run.model}` }
    : { ok: false, reason: run.reason };
}

type FallBack = (
  reason: PlacementFallbackReason,
  extra?: Partial<PlacementOutcome> & { detail?: string },
) => PlacementOutcome;

/** Who is considered, General when it can take the work, and the agents as placement read them. */
function readScope(
  request: PlacementRequest,
  deps: PlacementDeps,
):
  | { ok: true; scope: PlacementScope; general?: PlacementChoice; agentOf: (agentId: string) => PlacementAgent }
  | { ok: false; message: string } {
  const readAgent = deps.agents(request.model);
  const known = new Map<string, PlacementAgent>();
  const agentOf = (agentId: string) => {
    let agent = known.get(agentId);
    if (!agent) {
      agent = readAgent(agentId);
      known.set(agentId, agent);
    }
    return agent;
  };
  const mayStart = request.mayStart ?? (() => true);
  const choosable = (agentId: string) => mayStart(agentId) && agentOf(agentId).choosable;
  const scoped = placementScope(request, {
    teams: request.teams,
    callerAgentId: request.callerAgentId,
    ...(request.chatTeamId ? { chatTeamId: request.chatTeamId } : {}),
    projectAgents: request.projectAgents,
    choosable,
  });
  if (!scoped.ok) {
    return scoped;
  }
  const general =
    request.callerAgentId !== PLACEMENT_FALLBACK_AGENT_ID &&
    request.projectAgents.has(PLACEMENT_FALLBACK_AGENT_ID) &&
    choosable(PLACEMENT_FALLBACK_AGENT_ID);
  return {
    ok: true,
    scope: scoped.scope,
    agentOf,
    ...(general ? { general: { agentId: PLACEMENT_FALLBACK_AGENT_ID } } : {}),
  };
}

/** The best fit the model names within the scope, or the fallback and why. */
async function decide(
  request: PlacementRequest,
  deps: PlacementDeps,
  scope: PlacementScope,
  agentOf: (agentId: string) => PlacementAgent,
  fallBack: FallBack,
): Promise<PlacementOutcome> {
  if (scope.candidates.length === 0) {
    return fallBack("no-candidates");
  }
  const keyed = keyPlacementCandidates(scope.candidates, (agentId) => agentOf(agentId).card);
  const brief = placementBriefText(request.brief);
  const chooser = deps.chooser(request.model);
  const choice = chooser.choose();
  if (!choice) {
    return fallBack("not-asked", { detail: chooser.noModelReason() ?? "no model can answer for team placement" });
  }
  const asked =
    choice.kind === "judgement"
      ? await askDecisionModel(deps, request.model, choice, brief, keyed)
      : await askChatModel(deps, request.model, choice, brief, keyed);
  if (!asked.ok) {
    return fallBack("not-asked", { detail: asked.reason });
  }
  const verdict = placementVerdict(keyed, asked.scores, choice.kind);
  const next = verdict.next.map(placementChoiceOf);
  if (!verdict.chosen) {
    return fallBack(verdict.scored ? "no-fit" : "not-scored", { model: asked.model, next });
  }
  return {
    scope,
    chosen: placementChoiceOf(verdict.chosen),
    decidedBy: choice.kind === "judgement" ? "decision model" : "chat model",
    model: asked.model,
    next,
  };
}

/**
 * Choose who does the work, or say why no one was chosen. A failure before
 * the scope is known has nothing to fall back within, so it refuses with a
 * sentence, as a request that names no team or no scope does; one after it
 * still gives the work to General, with the reason.
 */
export async function placeWork(request: PlacementRequest, deps: PlacementDeps = PRODUCTION): Promise<PlacementAnswer> {
  let read: ReturnType<typeof readScope>;
  try {
    read = readScope(request, deps);
  } catch (error) {
    const reason = reasonOf(error, "the agents could not be read");
    log.warn("team placement: who to consider could not be read", {
      evt: "team-placement-unread",
      agentId: request.callerAgentId,
      error: reason,
    });
    return { ok: false, message: placementUnreadMessage(reason) };
  }
  if (!read.ok) {
    return read;
  }
  const { scope, general, agentOf } = read;
  const fallBack: FallBack = (reason, extra = {}) => {
    const { detail, ...rest } = extra;
    return {
      scope,
      ...(general ? { chosen: general } : {}),
      decidedBy: "fallback",
      next: [],
      ...rest,
      fallback: { reason, ...(detail ? { detail } : {}) },
    };
  };
  let outcome: PlacementOutcome;
  try {
    outcome = await decide(request, deps, scope, agentOf, fallBack);
  } catch (error) {
    outcome = fallBack("not-asked", { detail: reasonOf(error, "the model could not be asked") });
  }
  return answered(outcome, request);
}

/** Every placement logs one line: who was chosen, by which path, with what fit, for tuning the floors. Never the brief. */
function answered(outcome: PlacementOutcome, request: PlacementRequest): PlacementAnswer {
  log.info("team placement", {
    evt: "team-placement",
    agentId: request.callerAgentId,
    among: outcome.scope.among,
    teams: outcome.scope.teams.map((team) => team.id),
    candidates: outcome.scope.candidates.length,
    chosen: outcome.chosen?.agentId ?? null,
    fit: outcome.chosen?.fit ?? null,
    decidedBy: outcome.decidedBy,
    ...(outcome.model ? { model: outcome.model } : {}),
    ...(outcome.fallback ? { fallback: outcome.fallback.reason } : {}),
    ...(outcome.fallback?.detail ? { detail: outcome.fallback.detail } : {}),
    briefLen: request.brief.message.length,
  });
  return { ok: true, outcome };
}
