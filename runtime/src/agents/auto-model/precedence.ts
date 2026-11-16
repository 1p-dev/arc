/**
 * The order Auto takes for a chat (Frank, 2026-11-16). Auto runs for a chat
 * the operator started on Auto from its model picker, which is a pick for that
 * chat alone, and for a chat whose route is set to Auto pick.
 *
 * Started on Auto, the pick overrides the route the picker showed (an agent's
 * own chain, say) for that chat, and other chats keep it. Then:
 * 1. A run that declares its kind of work (a worker spawned for coding) and
 *    matches the operator's route for that kind is served by that route, in
 *    its own order, and Auto asks the decision model nothing.
 * 2. Otherwise the decision model is asked once, and in that one call it is
 *    asked which of the operator's routes for kinds of work the request is
 *    (work-routes.ts), or none.
 * 3. A kind it names whose route has a model serves the chat (choose.ts).
 * 4. Only when no route applies does Auto make its own choice.
 *
 * Started on Auto by an agent (a worker, a sub-agent or a teammate it
 * starts with `auto: true`), the chat is not the operator's pick: a rule the
 * operator wrote that matches it serves it, in its own order, or, when the rule
 * is itself an Auto pick, by one choice among its models, and Auto chooses
 * only where no rule matched (Frank, 2026-11-16: an agent's Auto start never
 * overrides the operator's rule).
 *
 * Not started on Auto, a route that matches the chat by its own conditions
 * already serves it, and Auto runs only when that route is itself an Auto
 * pick. A Default order set to Auto pick is top-level Auto and asks as above.
 * An Advanced Routing rule set to Auto pick is resolved in one step: Auto
 * picks among the rule's own models, or among every model when it lists none,
 * and is never asked which kind of work the request is, so a route can never
 * hand the chat back to Auto (Frank, 2026-11-16: "don't get a recursion going
 * on"). Pure: the caller hands in the route the router resolved.
 */

import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import type { ResolvedRoute } from "../routing/router.js";
import { ruleRoutesScope, WORK_KIND_TEXT } from "./work-routes.js";

/** What Auto does for a chat, decided once from the route that serves it. */
export type AutoRoutePlan =
  /** The operator's route for the kind of work the run declares serves it, and Auto asks nothing. */
  | { kind: "route"; ruleId: string }
  /** An agent started the chat on Auto and a rule the operator wrote matches it: the rule serves, and Auto asks nothing. */
  | { kind: "rule"; ruleId: string }
  /** The chat's route is an Advanced Routing rule set to Auto pick: one choice among its models, no kind of work asked. */
  | { kind: "pick"; ruleId: string; narrowTo: readonly string[] }
  /** Top-level Auto: the work is matched to the operator's routes in the one call, then Auto's own choice. */
  | { kind: "classify"; narrowTo: readonly string[] };

export function autoRoutePlan(params: {
  route: ResolvedRoute;
  /** The chat was started on Auto: by the operator from its model picker, or by an agent (`startedBy`). */
  startedOnAuto: boolean;
  /** Who started it on Auto: an agent's start is no pick of the operator's, so their rules come first. */
  startedBy?: "operator" | "agent";
  /** The scope the chat's run declares, when it declares one. */
  ownScope?: string;
  table: ModelRoutingConfig;
}): AutoRoutePlan {
  const { route, ownScope } = params;
  const defaultPick = route.autoPick && !route.autoPick.ruleId ? route.autoPick.models : [];
  if (!params.startedOnAuto) {
    return route.autoPick?.ruleId
      ? { kind: "pick", ruleId: route.autoPick.ruleId, narrowTo: route.autoPick.models }
      : { kind: "classify", narrowTo: defaultPick };
  }
  if (ownScope && ownScope in WORK_KIND_TEXT) {
    // The operator's rule for the run's own kind of work serves it: in its own
    // order, or, when it is itself an Auto pick, by one choice among its models.
    if (route.autoPick?.ruleId && ruleRoutesScope(params.table, route.autoPick.ruleId, ownScope)) {
      return { kind: "pick", ruleId: route.autoPick.ruleId, narrowTo: route.autoPick.models };
    }
    if (
      route.primary &&
      route.source === "rule" &&
      !route.autoPick &&
      route.matchedRuleId &&
      ruleRoutesScope(params.table, route.matchedRuleId, ownScope)
    ) {
      return { kind: "route", ruleId: route.matchedRuleId };
    }
  }
  if (params.startedBy === "agent") {
    // The operator's rule that matched the chat comes before an agent's Auto.
    if (route.autoPick?.ruleId) {
      return { kind: "pick", ruleId: route.autoPick.ruleId, narrowTo: route.autoPick.models };
    }
    if (route.primary && route.source === "rule" && route.matchedRuleId) {
      return { kind: "rule", ruleId: route.matchedRuleId };
    }
  }
  return { kind: "classify", narrowTo: defaultPick };
}

/** How Auto came to a chat's model, as the decision line and the session record say it. */
export type AutoRouteVia = "route" | "classified" | "auto";

/** The `evt` of the one line each Auto decision logs. */
export const AUTO_ROUTE_DECISION_EVT = "auto-route-decision";

/**
 * The words for a chat's stored Auto record (`SessionEntry.autoModelChoice`),
 * as the "why this model" read says them: "Auto chose openai/gpt-5.2 for this
 * chat (route: coding)". Undefined for a chat Auto has not decided for.
 */
export function autoChoiceWords(record: unknown): string | undefined {
  if (!record || typeof record !== "object") {
    return undefined;
  }
  const { model, route } = record as { model?: unknown; route?: unknown };
  if (typeof model !== "string" || !model) {
    return undefined;
  }
  return `Auto chose ${model} for this chat${typeof route === "string" && route ? ` (route: ${route})` : ""}`;
}
