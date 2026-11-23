/**
 * The routing rule a coding harness reads: the one the router resolves for scope `harness:<name>` (first match wins,
 * as everywhere in routing), or, when the router passes it over because none of its models can serve just now (which is
 * when a limit is being met), the first enabled rule that names the scope. It carries the harness's chain and its
 * option at a limit, and it is the harness's built-in routing profile (`profiles.ts`). One finder, so the pool's
 * option, the profile and the page read one rule.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelRoutingConfig, RoutingRule } from "../../config/types.model-routing.js";
import { harnessRoutingScope } from "../harness-scope.js";
import { resolveRoute } from "./router.js";
import { readRoutingTable } from "./store.js";

/** Whether a rule's conditions name the scope (an `eq` or `in` on `scope`). */
export function ruleNamesScope(rule: RoutingRule, scope: string): boolean {
  return rule.when.some(
    (predicate) =>
      predicate.provider === "scope" &&
      (Array.isArray(predicate.value) ? predicate.value.includes(scope) : predicate.value === scope),
  );
}

/** Undefined when there is none. Throws when the table cannot be read. */
export function findHarnessRule(
  harness: string,
  cfg?: PlayerOneConfig,
  table: Pick<ModelRoutingConfig, "rules"> = readRoutingTable(),
): RoutingRule | undefined {
  const scope = harnessRoutingScope(harness);
  const rules = table.rules ?? [];
  const route = resolveRoute({ cfg, context: { scope } });
  return route.source === "rule" && route.matchedRuleId
    ? (rules.find((rule) => rule.id === route.matchedRuleId) ??
        rules.find((rule) => rule.enabled !== false && ruleNamesScope(rule, scope)))
    : rules.find((rule) => rule.enabled !== false && ruleNamesScope(rule, scope));
}
