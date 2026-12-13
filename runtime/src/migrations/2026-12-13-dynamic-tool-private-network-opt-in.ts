/**
 * One-time upgrade migration: preserve existing owner-authored dynamic HTTP
 * tools whose authored URL targets localhost, the LAN, or a private address
 * (either as a literal host/IP or as a DNS name that resolves to a private
 * address) by setting `impl.allowPrivateNetwork: true` on their stored
 * definitions.
 *
 * WHY (existing automations keep working when a guard is added): Dynamic HTTP
 * tools now use strict SSRF guarding by default and require an explicit owner
 * opt-in (`impl.allowPrivateNetwork: true`) to reach private or local-network
 * hosts. Existing non-retired dynamic HTTP tools authored before this check
 * may point at an author-fixed private literal or a DNS name resolving to a
 * private range, so upgrading must preserve their opt-in without widening
 * access to any other host.
 *
 * TWO HALVES: DNS resolution is asynchronous, while `run` is synchronous inside
 * the migration runner's transaction. `prepare` classifies each candidate tool
 * host using `ssrf.ts`'s `isBlockedHostnameOrIp` on the literal host and on
 * every DNS answer; if a lookup fails, the tool is left alone (the runtime
 * refusal message explains how the owner can opt in). `run` writes the opt-in
 * only for tools classified in `prepare`.
 *
 * WHAT IT DOES NOT TOUCH:
 * - Retired tools (left as written; they cannot execute).
 * - Non-HTTP tools (alias / script).
 * - Tools whose `impl.allowPrivateNetwork` is already explicitly set (`true` or
 *   `false` — an explicit `false` opt-out is respected).
 * - Tools whose authored URL resolves only to public addresses, fails DNS
 *   lookup, or has a non-fixed origin.
 */

import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { type DynamicToolDefinition, resolveFixedOrigin } from "../agents/tools/dynamic/schema.js";
import { listDefinitionsSync, rewriteDefinitionSync } from "../agents/tools/dynamic/storage.js";
import { normalizeHostname } from "../infra/net/hostname.js";
import { isBlockedHostnameOrIp } from "../infra/net/ssrf.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const DYNAMIC_TOOL_PRIVATE_NETWORK_OPT_IN_ID = "2026-12-13-dynamic-tool-private-network-opt-in";

const DEFAULT_LOOKUP_TIMEOUT_MS = 5_000;

export type DynamicToolMigrationLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<readonly LookupAddress[]>;

export type DynamicToolPrivateNetworkMigrationDeps = {
  listDefinitions?: () => DynamicToolDefinition[];
  rewriteDefinition?: (def: DynamicToolDefinition) => void;
  lookup?: DynamicToolMigrationLookupFn;
  lookupTimeoutMs?: number;
};

export type DynamicToolPrivateNetworkPrepared = {
  toolNamesToOptIn: ReadonlySet<string>;
};

function extractCandidateHostname(def: DynamicToolDefinition): string | undefined {
  if (def.retiredAt || def.impl.kind !== "http") {
    return undefined;
  }
  if (def.impl.allowPrivateNetwork !== undefined) {
    return undefined;
  }
  const fixedOrigin = resolveFixedOrigin(def.impl.url);
  if (!fixedOrigin.ok) {
    return undefined;
  }
  const hostname = normalizeHostname(new URL(fixedOrigin.origin).hostname);
  return hostname || undefined;
}

function readPrepared(context: PlayerOneMigrationContext): DynamicToolPrivateNetworkPrepared | undefined {
  const value = context.prepared as DynamicToolPrivateNetworkPrepared | undefined;
  return value && typeof value === "object" && value.toolNamesToOptIn instanceof Set ? value : undefined;
}

function needsPrivateNetworkOptIn(
  def: DynamicToolDefinition,
  prepared: DynamicToolPrivateNetworkPrepared,
): boolean {
  return extractCandidateHostname(def) !== undefined && prepared.toolNamesToOptIn.has(def.name);
}

async function resolvesToPrivateAddress(
  hostname: string,
  lookupFn: DynamicToolMigrationLookupFn,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const results = await Promise.race([
      lookupFn(hostname, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`DNS lookup timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
    // Reuse ssrf.ts's exact classifier so DNS-answer classification never drifts.
    return results.some((entry) => isBlockedHostnameOrIp(entry.address));
  } catch {
    // If lookup fails, leave the tool alone; the refusal text tells the owner how to opt in.
    return false;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createDynamicToolPrivateNetworkOptInMigration(
  deps: DynamicToolPrivateNetworkMigrationDeps = {},
): PlayerOneMigration {
  const listDefinitions = deps.listDefinitions ?? listDefinitionsSync;
  const rewriteDefinition = deps.rewriteDefinition ?? rewriteDefinitionSync;
  const lookupFn: DynamicToolMigrationLookupFn = deps.lookup ?? dnsLookup;
  const lookupTimeoutMs = deps.lookupTimeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS;

  return {
    id: DYNAMIC_TOOL_PRIVATE_NETWORK_OPT_IN_ID,
    introducedIn: "4.0.69",
    kind: "boot-once",
    prepare: async (): Promise<DynamicToolPrivateNetworkPrepared> => {
      const toolNamesToOptIn = new Set<string>();
      const pendingByHost = new Map<string, string[]>();

      for (const def of listDefinitions()) {
        const hostname = extractCandidateHostname(def);
        if (!hostname) {
          continue;
        }
        if (isBlockedHostnameOrIp(hostname)) {
          toolNamesToOptIn.add(def.name);
          continue;
        }
        const names = pendingByHost.get(hostname);
        if (names) {
          names.push(def.name);
        } else {
          pendingByHost.set(hostname, [def.name]);
        }
      }

      await Promise.all(
        Array.from(pendingByHost.entries(), async ([hostname, toolNames]) => {
          if (await resolvesToPrivateAddress(hostname, lookupFn, lookupTimeoutMs)) {
            for (const name of toolNames) {
              toolNamesToOptIn.add(name);
            }
          }
        }),
      );

      return { toolNamesToOptIn };
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        // Rolled back and retried on the next boot, which prepares first.
        throw new Error("not prepared: dynamic tool host classification did not run on this boot");
      }
      const migrated: string[] = [];
      for (const def of listDefinitions()) {
        if (!needsPrivateNetworkOptIn(def, prepared) || def.impl.kind !== "http") {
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
        context.log.info(
          `evt=dynamic_tool_private_network_opt_in_migrated count=${migrated.length} tools=${migrated.join(",")}`,
        );
      }
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        return false;
      }
      return listDefinitions().every((def) => !needsPrivateNetworkOptIn(def, prepared));
    },
  };
}

export const migration: PlayerOneMigration = createDynamicToolPrivateNetworkOptInMigration();
