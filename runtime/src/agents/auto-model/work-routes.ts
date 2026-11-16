/**
 * The operator's routes for kinds of work, for Auto to match a request to.
 *
 * An advanced routing rule on a `scope` condition names a kind of work
 * ("coding", "reasoning") that the router applies when a run declares it, as a
 * job worker spawned for coding work does. A chat declares none, so a "code
 * this" chat never met the operator's coding rule. Auto asks the decision
 * model which of those kinds the request is, and the router answers what that
 * kind's route is in the chat's own context: its agent, surface and channel
 * still apply, and so does the rules' order.
 *
 * Only kinds a rule names are offered, and only those whose route is a rule
 * other than the one the chat already matched. Pure: the caller hands in the
 * router.
 */

import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import type { ResolvedRoute, RoutedRoute } from "../routing/router.js";

/** The kinds of work a request can be, by routing scope, as the decision model is told them. */
export const WORK_KIND_TEXT: Readonly<Record<string, string>> = {
  coding: "Code: writing, changing, reviewing, testing or debugging code, or designing how code is built.",
  reasoning:
    "Research and reasoning: investigating, analysing, planning carefully, or working a hard problem through step by step.",
  translate: "Translation from one language to another.",
  vision: "Reading or describing an image.",
};

/** The option for a request that is none of the routed kinds. */
export const NO_WORK_KIND = "none";
export const NO_WORK_KIND_TEXT = "None of these: conversation, a quick question, or other work.";

/** A kind of work the operator routes, and the route the chat would take for it. */
export interface AutoWorkRoute {
  scope: string;
  ruleId: string;
  route: RoutedRoute;
}

function scopeValues(predicate: { op?: string; value: string | string[] }): string[] {
  if (predicate.op === "matches") {
    return [];
  }
  return Array.isArray(predicate.value) ? predicate.value : [predicate.value];
}

/** Whether the operator's rule routes this kind of work by a `scope` condition. */
export function ruleRoutesScope(table: ModelRoutingConfig, ruleId: string, scope: string): boolean {
  const rule = table.rules?.find((candidate) => candidate.id === ruleId);
  return (
    rule?.when.some((predicate) => predicate.provider === "scope" && scopeValues(predicate).includes(scope)) ?? false
  );
}

/** The kinds of work the enabled rules name on a `scope` condition, in rule order. */
export function routedWorkKinds(table: ModelRoutingConfig): string[] {
  const kinds = new Set<string>();
  for (const rule of table.rules ?? []) {
    if (rule.enabled === false) {
      continue;
    }
    for (const predicate of rule.when) {
      if (predicate.provider !== "scope") {
        continue;
      }
      for (const value of scopeValues(predicate)) {
        if (value in WORK_KIND_TEXT) {
          kinds.add(value);
        }
      }
    }
  }
  return [...kinds];
}

/**
 * The kinds of work this chat's request may be matched to, each with the rule
 * the router chose for it. None for a run that already declares a kind of
 * work (a worker spawned for coding): its route already is that kind's. A
 * run's other scopes (a helper's `subagent`) are set aside for the question.
 */
export function autoWorkRoutes(params: {
  table: ModelRoutingConfig;
  /** The rule the chat's own route came from, when one did. */
  ownRuleId?: string;
  /** The scope the chat's run declares, when it declares one. */
  ownScope?: string;
  /** The router, in the chat's own context with this scope declared. */
  routeFor: (scope: string) => ResolvedRoute;
}): AutoWorkRoute[] {
  if (params.ownScope && params.ownScope in WORK_KIND_TEXT) {
    return [];
  }
  return routedWorkKinds(params.table).flatMap((scope): AutoWorkRoute[] => {
    const route = params.routeFor(scope);
    if (!route.primary || route.source !== "rule" || !route.matchedRuleId || route.matchedRuleId === params.ownRuleId) {
      return [];
    }
    return [{ scope, ruleId: route.matchedRuleId, route }];
  });
}
