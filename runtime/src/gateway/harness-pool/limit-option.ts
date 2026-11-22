/**
 * What a harness's routing does at an account's limit: the option of the routing profile its session's key is bound to
 * (`agents/routing/profiles.ts`; a built-in one is its harness's rule), else the `onLimit` on the routing rule for scope
 * `harness:<name>`.
 *
 * Read through the router's own resolution, so the rule that picks the harness's model is the rule that carries its
 * option (first match wins, as everywhere in routing), and read per request, so an edit on the Admin page applies to
 * the next request. When the router resolves no rule for the harness, the first enabled rule that names its scope
 * carries the option. A harness with no rule, a rule with no option, or a store that cannot be read, reads as the
 * default.
 */

import { findHarnessRule } from "../../agents/routing/harness-rule.js";
import { readRoutingProfile } from "../../agents/routing/profiles.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { DEFAULT_ON_LIMIT, type RoutingOnLimit } from "../../config/types.model-routing.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("gateway/harness-pool");

export function readHarnessOnLimit(
  harness: string | undefined,
  cfg?: PlayerOneConfig,
  /** The routing profile the session's key is bound to, read per request so an edit applies to the next one. */
  profile?: string,
): RoutingOnLimit {
  if (!harness) {
    return DEFAULT_ON_LIMIT;
  }
  try {
    if (profile) {
      return readRoutingProfile(profile, cfg ? { cfg } : {})?.onLimit ?? DEFAULT_ON_LIMIT;
    }
    return findHarnessRule(harness, cfg)?.onLimit ?? DEFAULT_ON_LIMIT;
  } catch (error) {
    log.warn(`evt=harness-pool-on-limit-unread harness=${harness} error=${String(error)}`);
    return DEFAULT_ON_LIMIT;
  }
}
