/**
 * The background jobs that ask the Model Router for a need without saying so.
 *
 * A job that is not the chat itself runs on a model picked for what it needs
 * (`cheap` or `fast`, catalog/curated-models.ts), not on the chat's model. Most
 * callers pass `need` on the routing context they build. These jobs reach the
 * router through paths that already carry a surface or a scope and no more, so
 * the router reads their need from this table: an OpenAI-compatible request
 * from Fold, a chat title, a summarise_file chunk summary, context_search's
 * ranking. The operator ruled each one (2026-09-25: "fold -cheap, titles
 * cheap, summaries cheap"; "picks the cheapest for fold, and the fastest for
 * search_context").
 *
 * These are the default rules the routing page lists (routing.get's
 * `defaultRules`). An operator rule that matches the job wins, "which ofc gets
 * overridden by any specific rules they have set": the need tier sits below
 * the rules. Every job here runs on a session of its own (a throwaway session
 * per Fold request, no session at all for a title, a hidden task session per
 * chunk), so no chat's pinned model reaches it.
 */

import type { RankedModelNeed } from "../../catalog/curated-models.js";
import type { RoutingPredicate, RoutingRule } from "../../config/types.model-routing.js";
import type { RoutingContext } from "./providers.js";

/** The run scope a chat title declares (the titler, and the Telegram DM topic label: the same job). */
export const AUTO_TITLE_ROUTING_SCOPE = "auto-title";

/** The run scope summarise_file's chunk summaries declare, so their need and any operator rule can find them. */
export const SUMMARISE_FILE_ROUTING_SCOPE = "summarise-file";

/**
 * The run scope context_search's ranker resolves its model under. It lives
 * here so the table can name it without importing the ranker's lazy-loaded
 * runtime module, which re-exports it.
 */
export const SEARCH_RANKING_ROUTING_SCOPE = "search-ranking";

/**
 * The run scope the browser tool's locate step resolves its model under: the
 * side call that picks the element an agent named with `find` or `steps` on
 * `act` (private-repo/1p/plans/browser-locate/). Declared here for the same reason as the
 * ranker's scope.
 */
export const BROWSER_LOCATE_ROUTING_SCOPE = "browser-locate";

/**
 * The run scope the models tool's recommend action asks a chat model under
 * when no decision model answers (the decision service's chat fallback,
 * agents/auto-model/recommend.ts), so an operator rule can pick that model.
 */
export const MODEL_RECOMMEND_ROUTING_SCOPE = "model-recommend";

/**
 * The run scope team placement resolves its model under: the call that picks
 * which agent takes a piece of work when `teammate` start names none
 * (`teams/placement/`; private-repo/1p/plans/teams/PLAN.md, "Placing
 * work"). An operator rule for it ("Team placement") picks that model.
 */
export const TEAM_PLACEMENT_ROUTING_SCOPE = "team-placement";

/**
 * The run scope Flowdown's semantic lint declares on both of its review passes, so an operator rule can find it. It
 * has no need and is deliberately absent from the table below: it is not a role name either, so with no rule the lint
 * runs on the default chain, as it did before it declared a scope. Without its own scope it would take "passthrough"
 * from its agent's route role, which the router's capability tier answers ahead of the default chain.
 */
export const FLOWDOWN_LINT_ROUTING_SCOPE = "flowdown-lint";

/** One job the table names: the surface or the scope it arrives with, and its need. */
export type BuiltInNeed = {
  need: RankedModelNeed;
  surface?: string;
  scope?: string;
  /**
   * The job runs inside a chat the operator is using (a title, a file summary,
   * search ranking), so it may fall back to that chat's own model; false for
   * one no person watches (Fold), which never falls onto an account whose
   * terms rule out background use.
   */
  attended: boolean;
  /** What the job is, for the reader and the tests. */
  job: string;
  /** The job's short name in a sentence an operator reads ("so Fold has no model"). */
  label: string;
};

export const BUILT_IN_NEEDS: readonly BuiltInNeed[] = [
  {
    surface: "fold",
    need: "cheap",
    attended: false,
    job: "Fold's file summaries (the OpenAI-compatible endpoint, as passthrough)",
    label: "Fold",
  },
  {
    scope: AUTO_TITLE_ROUTING_SCOPE,
    need: "cheap",
    attended: true,
    job: "chat titles and the Telegram DM topic label",
    label: "chat titles",
  },
  {
    scope: SUMMARISE_FILE_ROUTING_SCOPE,
    need: "cheap",
    attended: true,
    job: "summarise_file's chunk summaries",
    label: "file summaries",
  },
  {
    scope: SEARCH_RANKING_ROUTING_SCOPE,
    need: "fast",
    attended: true,
    job: "context_search's result ranking",
    label: "search ranking",
  },
  {
    scope: BROWSER_LOCATE_ROUTING_SCOPE,
    need: "fast",
    attended: true,
    job: "the browser tool's element locate (find and steps on act)",
    label: "browser locate",
  },
  {
    scope: MODEL_RECOMMEND_ROUTING_SCOPE,
    need: "fast",
    attended: true,
    job: "the models tool's model recommendation, when no decision model answers",
    label: "model recommendations",
  },
  {
    scope: TEAM_PLACEMENT_ROUTING_SCOPE,
    need: "fast",
    attended: true,
    job: "team placement: which agent takes the work a teammate start names no agent for",
    label: "team placement",
  },
];

/** The table's entry for a run, by its surface or scope, else none. */
export function builtInJob(ctx: Pick<RoutingContext, "surface" | "scope">): BuiltInNeed | undefined {
  const surface = ctx.surface?.trim().toLowerCase();
  const scope = ctx.scope?.trim().toLowerCase();
  return BUILT_IN_NEEDS.find(
    (entry) =>
      (entry.surface !== undefined && entry.surface === surface) ||
      (entry.scope !== undefined && entry.scope === scope),
  );
}

/** The need a run asks for when its caller named none: the table's, by surface or scope, else none. */
export function builtInNeed(ctx: Pick<RoutingContext, "surface" | "scope">): RankedModelNeed | undefined {
  return builtInJob(ctx)?.need;
}

/** One default rule as the routing page shows it: the table's entry, and the operator rule that covers it, if one does. */
export type DefaultRule = {
  /** `surface:<name>` or `scope:<name>`, stable across releases. */
  id: string;
  job: string;
  need: RankedModelNeed;
  surface?: string;
  scope?: string;
  /** The first enabled operator rule whose conditions name this job's surface or scope: it decides instead. */
  overriddenBy?: string;
};

function predicateNames(predicate: RoutingPredicate, provider: string, name: string): boolean {
  if (predicate.provider !== provider) {
    return false;
  }
  return Array.isArray(predicate.value)
    ? (predicate.op ?? "in") !== "matches" && predicate.value.some((value) => value.trim().toLowerCase() === name)
    : (predicate.op ?? "eq") === "eq" && predicate.value.trim().toLowerCase() === name;
}

/**
 * The default rules, each with the operator rule that covers it: an enabled
 * rule with a condition that names the job's surface or scope. A rule that
 * only happens to match the job (every run of one agent) is that agent's
 * route, not a choice for the job, so it is not named.
 */
export function describeDefaultRules(rules: readonly RoutingRule[] | undefined): DefaultRule[] {
  return BUILT_IN_NEEDS.map((entry) => {
    const [provider, name] = entry.surface !== undefined ? ["surface", entry.surface] : ["scope", entry.scope ?? ""];
    const covering = (rules ?? []).find(
      (rule) => rule.enabled !== false && rule.when.some((predicate) => predicateNames(predicate, provider, name)),
    );
    return {
      id: `${provider}:${name}`,
      job: entry.job,
      need: entry.need,
      ...(entry.surface !== undefined ? { surface: entry.surface } : { scope: name }),
      ...(covering ? { overriddenBy: covering.id } : {}),
    };
  });
}
