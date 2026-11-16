/**
 * Placing work (private-repo/1p/plans/teams/PLAN.md, "Placing work"): the
 * shapes of the one service that chooses which agent takes a piece of work
 * when the caller names none. A team is advice: placement reads it to choose,
 * and nothing here is a rule or a permission.
 *
 * The service is `placement.runtime.ts` (`placeWork`); who is considered is
 * `scope.ts`, and how the answer is read is `decide.ts`.
 */

import type { HelperModelContext } from "../../agents/routing/helper-model.runtime.js";
import type { Team } from "../types.js";

/** Whom placement considers when no team is named: this chat's team, the caller's teams, or any agent. */
export const PLACEMENT_AMONG = ["team", "my_teams", "any"] as const;
export type PlacementAmong = (typeof PLACEMENT_AMONG)[number];

/** A team as placement names it. */
export type TeamRef = { id: string; name: string };

/** What the work is: what the call already carries. */
export type PlacementBrief = { title?: string; description?: string; message: string };

/** One agent placement may choose, with what the decision reads about it. */
export type PlacementCandidate = {
  agentId: string;
  /** The team it is considered from, and what it is there: its role, title and notes. */
  team?: TeamRef;
  role?: string;
  title?: string;
  summary?: string;
  description?: string;
  /** Considered as any agent: its roles in the project's teams, such as "reviewer in Legal". */
  teamRoles?: string[];
};

/** Who was considered, and what was left out. */
export type PlacementScope = {
  among: PlacementAmong;
  /** The teams considered: the named team, this chat's team, or the caller's teams; none for `any`. */
  teams: TeamRef[];
  candidates: PlacementCandidate[];
  /** How many could have been considered, when that was more than the cap and only the first were. */
  uncapped?: number;
  /** Members of those teams whose agent is not in the project, so not considered. */
  notInProject: Array<{ agentId: string; team: TeamRef }>;
  /** What the caller could ask for instead, narrowest first. Placement never widens by itself. */
  wider: PlacementAmong[];
};

export type PlacementRequest = {
  brief: PlacementBrief;
  /** A team of the project, by id or by name (case and surrounding space ignored). */
  team?: string;
  among?: PlacementAmong;
  /** The project's teams with their members, as `listTeams({ projectId })` answers them. */
  teams: readonly Team[];
  /** The agent asking, as member rows key it: never chosen. */
  callerAgentId: string;
  /** The team the asking chat works in, if any. */
  chatTeamId?: string;
  /** The agents registered here and linked to the project. */
  projectAgents: ReadonlySet<string>;
  /** Whether the caller may start this agent (its agent-to-agent policy); every agent when absent. */
  mayStart?: (agentId: string) => boolean;
  /** The calling agent and its turn: whose routing picks the model that decides, as for search ranking. */
  model: HelperModelContext;
};

/** An agent placement names: the one chosen, or one that came next. */
export type PlacementChoice = {
  agentId: string;
  team?: TeamRef;
  /** Its role in that team. */
  role?: string;
  /** How well it fits, 0 to 1, as the deciding model put it. */
  fit?: number;
};

/** Which path decided: a decision model, a chat model, or the fallback when neither chose. */
export type PlacementDecidedBy = "decision model" | "chat model" | "fallback";

/** Why the work went to the fallback: no clear fit, no one to consider, no model asked, or a model that scored no one. */
export type PlacementFallbackReason = "no-fit" | "no-candidates" | "not-asked" | "not-scored";

export type PlacementOutcome = {
  scope: PlacementScope;
  /** Who is to be started: the best fit, General as the fallback, or no one. */
  chosen?: PlacementChoice;
  decidedBy: PlacementDecidedBy;
  /** The model that answered, `provider/model`, when one did. */
  model?: string;
  /** After the chosen one, the next best; with no clear fit, the closest. */
  next: PlacementChoice[];
  /** Why it fell back, and the model's failure when it could not be asked. */
  fallback?: { reason: PlacementFallbackReason; detail?: string };
};

export type PlacementAnswer = { ok: true; outcome: PlacementOutcome } | { ok: false; message: string };
