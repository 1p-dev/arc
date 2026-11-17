/**
 * What a harness's routing does at an account's limit: the `onLimit` on the routing rule for scope `harness:<name>`.
 *
 * Read through the router's own resolution, so the rule that picks the harness's model is the rule that carries its
 * option (first match wins, as everywhere in routing), and read per request, so an edit on the Admin page applies to
 * the next request. When the router resolves no rule for the harness, the first enabled rule that names its scope
 * carries the option. A harness with no rule, a rule with no option, or a store that cannot be read, reads as the
 * default.
 */

import { harnessRoutingScope } from "../../agents/harness-scope.js";
import { resolveRoute } from "../../agents/routing/router.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { DEFAULT_ON_LIMIT, type RoutingOnLimit, type RoutingRule } from "../../config/types.model-routing.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("gateway/harness-pool");

function namesScope(rule: RoutingRule, scope: string): boolean {
  return rule.when.some(
    (predicate) =>
      predicate.provider === "scope" &&
      (Array.isArray(predicate.value) ? predicate.value.includes(scope) : predicate.value === scope),
  );
}

/**
 * The routing rule a harness's routing reads: the one the router resolves for scope `harness:<name>`, or, when the
 * router passes it over because none of its models can serve just now, the first enabled rule that names the scope.
 * Undefined when there is none. Throws when the table cannot be read; `readHarnessOnLimit` turns that into the default.
 */
export function findHarnessRule(harness: string, cfg?: PlayerOneConfig): RoutingRule | undefined {
  const scope = harnessRoutingScope(harness);
  const rules = readRoutingTable().rules ?? [];
  const route = resolveRoute({ cfg, context: { scope } });
  return route.source === "rule" && route.matchedRuleId
    ? rules.find((rule) => rule.id === route.matchedRuleId)
    : // The router passes a rule over when none of its models can serve just now, which is when a limit is being
      // met: the option is the rule's all the same, so the rule is found by its scope.
      rules.find((rule) => rule.enabled !== false && namesScope(rule, scope));
}

export function readHarnessOnLimit(harness: string | undefined, cfg?: PlayerOneConfig): RoutingOnLimit {
  if (!harness) {
    return DEFAULT_ON_LIMIT;
  }
  try {
    return findHarnessRule(harness, cfg)?.onLimit ?? DEFAULT_ON_LIMIT;
  } catch (error) {
    log.warn(`evt=harness-pool-on-limit-unread harness=${harness} error=${String(error)}`);
    return DEFAULT_ON_LIMIT;
  }
}
