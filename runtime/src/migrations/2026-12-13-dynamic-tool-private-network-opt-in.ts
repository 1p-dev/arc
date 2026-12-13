/**
 * One-time upgrade migration: preserve existing owner-authored dynamic HTTP
 * tools whose authored URL targets localhost, the LAN, or a private address by
 * setting `impl.allowPrivateNetwork: true` on their stored definitions.
 *
 * WHY (T-1213 / S4-49c-B15, Frank's "existing automations never lose abilities"
 * rule): Dynamic HTTP tools now use strict SSRF guarding by default and require
 * an explicit owner opt-in (`impl.allowPrivateNetwork: true`) to reach private
 * or local-network hosts. Existing non-retired dynamic HTTP tools authored
 * before this check already point at an author-fixed private host, so upgrading
 * must preserve their opt-in without widening access to any other host.
 *
 * WHAT IT DOES NOT TOUCH:
 * - Retired tools (left as written; they cannot execute).
 * - Non-HTTP tools (alias / script).
 * - Tools whose `impl.allowPrivateNetwork` is already explicitly set (`true` or
 *   `false` — an explicit `false` opt-out is respected).
 * - Tools whose authored URL is public or has a non-fixed origin.
 */

import { type DynamicToolDefinition, resolveFixedOrigin } from "../agents/tools/dynamic/schema.js";
import { listDefinitionsSync, rewriteDefinitionSync } from "../agents/tools/dynamic/storage.js";
import { isBlockedHostnameOrIp } from "../infra/net/ssrf.js";
import type { PlayerOneMigration } from "./types.js";

export const DYNAMIC_TOOL_PRIVATE_NETWORK_OPT_IN_ID = "2026-12-13-dynamic-tool-private-network-opt-in";

export type DynamicToolPrivateNetworkMigrationDeps = {
  listDefinitions?: () => DynamicToolDefinition[];
  rewriteDefinition?: (def: DynamicToolDefinition) => void;
};

function needsPrivateNetworkOptIn(def: DynamicToolDefinition): boolean {
  if (def.retiredAt || def.impl.kind !== "http") {
    return false;
  }
  if (def.impl.allowPrivateNetwork !== undefined) {
    return false;
  }
  const fixedOrigin = resolveFixedOrigin(def.impl.url);
  if (!fixedOrigin.ok) {
    return false;
  }
  const hostname = new URL(fixedOrigin.origin).hostname;
  return isBlockedHostnameOrIp(hostname);
}

export function createDynamicToolPrivateNetworkOptInMigration(
  deps: DynamicToolPrivateNetworkMigrationDeps = {},
): PlayerOneMigration {
  const listDefinitions = deps.listDefinitions ?? listDefinitionsSync;
  const rewriteDefinition = deps.rewriteDefinition ?? rewriteDefinitionSync;

  return {
    id: DYNAMIC_TOOL_PRIVATE_NETWORK_OPT_IN_ID,
    introducedIn: "4.0.69",
    kind: "boot-once",
    run: ({ log }) => {
      const migrated: string[] = [];
      for (const def of listDefinitions()) {
        if (!needsPrivateNetworkOptIn(def) || def.impl.kind !== "http") {
          continue;
        }
        const updated: DynamicToolDefinition = {
          ...def,
          impl: {
            ...def.impl,
            allowPrivateNetwork: true,
          },
        };
        rewriteDefinition(updated);
        migrated.push(def.name);
      }
      if (migrated.length > 0) {
        log.info(
          `evt=dynamic_tool_private_network_opt_in_migrated count=${migrated.length} tools=${migrated.join(",")}`,
        );
      }
    },
    verify: () => listDefinitions().every((def) => !needsPrivateNetworkOptIn(def)),
  };
}

export const migration: PlayerOneMigration = createDynamicToolPrivateNetworkOptInMigration();
