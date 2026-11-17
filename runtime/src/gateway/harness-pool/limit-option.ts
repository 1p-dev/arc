/**
 * What a harness's routing does at an account's limit: the `onLimit` on the routing rule for scope `harness:<name>`.
 *
 * Read through the router's own resolution, so the rule that picks the harness's model is the rule that carries its
 * option (first match wins, as everywhere in routing), and read per request, so an edit on the Admin page applies to
 * the next request. A harness with no rule, a rule with no option, or a store that cannot be read, reads as the default.
 */

import { resolveRoute } from "../../agents/routing/router.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { DEFAULT_ON_LIMIT, type RoutingOnLimit } from "../../config/types.model-routing.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("gateway/harness-pool");

export function readHarnessOnLimit(harness: string | undefined, cfg?: PlayerOneConfig): RoutingOnLimit {
  if (!harness) {
    return DEFAULT_ON_LIMIT;
  }
  try {
    const route = resolveRoute({ cfg, context: { scope: `harness:${harness}` } });
    if (route.source !== "rule" || !route.matchedRuleId) {
      return DEFAULT_ON_LIMIT;
    }
    return readRoutingTable().rules?.find((rule) => rule.id === route.matchedRuleId)?.onLimit ?? DEFAULT_ON_LIMIT;
  } catch (error) {
    log.warn(`evt=harness-pool-on-limit-unread harness=${harness} error=${String(error)}`);
    return DEFAULT_ON_LIMIT;
  }
}
