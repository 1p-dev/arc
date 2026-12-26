/**
 * Which providers' pools serve a harness: its routing rule's models' providers in chain order, else the harness's own.
 * The Admin page reads it to list the pools (`view.ts`), and the session manager to decide whether Arc has an account
 * to route the harness to (`plan-account.ts`), so both see the same pools.
 */

import { harnessProviderOf } from "../../agents/harness-model.js";
import { buildModelAliasIndex, resolveModelRefFromString } from "../../agents/model-selection.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { findHarnessRule } from "../../agents/routing/harness-rule.js";
import { listRefModels } from "../../agents/routing/list-ref.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { ownSignInProviderOf } from "../../canon/harnesses/index.js";
import { machineSignInProviderOfHarness } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { RoutingRule } from "../../config/types.model-routing.js";

export type PoolProviderReads = {
  /** The chain entries a rule's `use` names (`listRefModels`: inline models, or a named list's). */
  ruleModels: (rule: RoutingRule) => string[];
  /** The provider a chain entry's model is served by, read as the router reads it; undefined when it reads as none. */
  providerOfEntry: (entry: string) => string | undefined;
};

/** A chain entry's model, parsed as the router's compiler parses it: the level off, then bare ids and aliases. */
export function chainEntryRefReader(
  cfg: PlayerOneConfig | undefined,
): (entry: string) => { provider: string; model: string } | undefined {
  let aliasIndex: ReturnType<typeof buildModelAliasIndex> | undefined;
  return (entry) => {
    aliasIndex ??= buildModelAliasIndex({ cfg: cfg ?? {} });
    const parsed = splitTrailingThinkingLevel(entry);
    const resolved =
      parsed.invalidThinking === undefined ? resolveModelRefFromString({ raw: parsed.ref, aliasIndex }) : null;
    return resolved ? { provider: normalizeProviderId(resolved.ref.provider), model: resolved.ref.model } : undefined;
  };
}

/** The provider of that model. */
export function chainEntryProviderReader(cfg: PlayerOneConfig | undefined): (entry: string) => string | undefined {
  const read = chainEntryRefReader(cfg);
  return (entry) => read(entry)?.provider;
}

/**
 * The providers whose pools serve the harness: its rule's models' providers in chain order (a `{ role, provider }`
 * rule names its provider), else the harness's own. A harness on its own sign-in has its sign-in's provider alone
 * (canon `login.provider`).
 */
export function harnessPoolProviders(
  harness: string,
  rule: RoutingRule | undefined,
  reads: PoolProviderReads,
): string[] {
  // A harness on its own sign-in is served by its sign-in's accounts alone, one per computer; it never routes.
  const ownSignIn = ownSignInProviderOf(harness) ?? machineSignInProviderOfHarness(harness);
  if (ownSignIn) {
    return [ownSignIn];
  }
  const providers: string[] = [];
  const add = (provider: string | undefined) => {
    if (provider && !providers.includes(provider)) {
      providers.push(provider);
    }
  };
  for (const entry of rule ? reads.ruleModels(rule) : []) {
    add(reads.providerOfEntry(entry));
  }
  if (rule && "role" in rule.use && rule.use.provider) {
    add(normalizeProviderId(rule.use.provider));
  }
  if (providers.length === 0) {
    add(harnessProviderOf(harness));
  }
  return providers;
}

/** The same, read from the routing table now. Throws when the table cannot be read. */
export function readHarnessPoolProviders(harness: string, cfg?: PlayerOneConfig): string[] {
  return harnessPoolProviders(harness, findHarnessRule(harness, cfg), {
    ruleModels: (rule) => listRefModels(readRoutingTable(), rule.use),
    providerOfEntry: chainEntryProviderReader(cfg),
  });
}
