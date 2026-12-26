/**
 * The routing rule a coding harness reads: the one the router resolves for scope `harness:<name>` (first match wins,
 * as everywhere in routing), or, when the router passes it over because none of its models can serve just now (which is
 * when a limit is being met), the first enabled rule whose conditions hold for the scope, else one that names the scope
 * beside other conditions. A rule with an entry that names an account is
 * never passed over for a later one, whose accounts would pay in its place. It carries the harness's chain and its
 * option at a limit, and it is the harness's built-in routing profile (`profiles.ts`). One finder, so the pool's
 * option, the profile and the page read one rule.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelRoutingConfig, RoutingRule } from "../../config/types.model-routing.js";
import { harnessRoutingScope } from "../harness-scope.js";
import { accountNamingRef } from "./agent-named-entries.js";
import { listRefModels } from "./list-ref.js";
import { compilePredicate, matchesPredicate } from "./providers.js";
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

/** Whether the router would ask the rule for the scope: it is on, and every condition of it holds. */
function ruleSpeaksFor(rule: RoutingRule, scope: string): boolean {
  return (
    rule.enabled !== false &&
    rule.when.length > 0 &&
    rule.when.every((predicate) => {
      const { compiled, problem } = compilePredicate(predicate);
      return problem === undefined && matchesPredicate(compiled, { scope });
    })
  );
}

/** Undefined when there is none. Throws when the table cannot be read. */
export function findHarnessRule(
  harness: string,
  cfg?: PlayerOneConfig,
  table: Pick<ModelRoutingConfig, "rules" | "lists"> = readRoutingTable(),
): RoutingRule | undefined {
  const scope = harnessRoutingScope(harness);
  const rules = table.rules ?? [];
  const route = resolveRoute({ cfg, context: { scope } });
  const routed = route.source === "rule" ? route.matchedRuleId : undefined;
  const speaks = (rule: RoutingRule) => ruleSpeaksFor(rule, scope);
  // An Auto pick chooses among its models itself, so its entries hold nothing.
  const namesAccount = (rule: RoutingRule) =>
    !("auto" in rule.use) &&
    speaks(rule) &&
    listRefModels(table, rule.use).some((entry) => accountNamingRef(entry) !== undefined);
  return (
    (routed ? rules.find((rule) => rule.id === routed || namesAccount(rule)) : undefined) ??
    rules.find(speaks) ??
    rules.find((rule) => rule.enabled !== false && ruleNamesScope(rule, scope))
  );
}
