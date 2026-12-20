// Superseded models in routing chains.
//
// When the catalogue drops a model because a newer row replaces it
// (curatedSuccessor in catalog/curated-models.ts), every chain that still
// names it would otherwise lose that entry: the compiler skips models the
// catalogue does not know, so a chain silently shrinks and one that named only
// dropped models goes empty. Instead the router rewrites the routing table
// (default, rules, lists) to the successor whenever it re-primes against a
// changed catalogue, which includes boot, so operators see the new model in
// the table rather than an entry the compiler quietly ignores. Per-chat routes
// are one row per chat and are never scanned: each resolves to its successor
// in memory when its turn reads it, and that one row is persisted by a
// compare-and-swap point write. Activations are short-lived and are only
// replaced in memory.
//
// Each entry keeps its account (`@profile`) and its own thinking level. When
// the successor is already in the chain, the rewritten entry is dropped and the
// earlier one wins, so a chain never names one model twice.

import { chainEntryDedupeKey, formatChainEntry, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { curatedSuccessor } from "../../catalog/curated-models.js";
import type { RoutingListRef } from "../../config/types.model-routing.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { compareAndSwapSessionRoute, rewriteStoredModelChains } from "./store.js";

const log = createSubsystemLogger("model-router");

/** The entry pointed at its successor, or undefined when its model is current or unknown. */
export function supersedeChainEntry(entry: string): string | undefined {
  const { ref, thinking, harness, invalidThinking, invalidHarness } = splitTrailingThinkingLevel(entry);
  // A malformed level or harness is the compiler's to report; never rewrite around it.
  if (invalidThinking !== undefined || invalidHarness !== undefined) {
    return undefined;
  }
  const { model: bareRef, profile: rawProfile } = splitTrailingAuthProfile(ref);
  const slash = bareRef.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  const provider = bareRef.slice(0, slash);
  const model = bareRef.slice(slash + 1);
  const profile = rawProfile ? `@${rawProfile}` : "";
  const successor = curatedSuccessor(provider, model);
  if (!successor) {
    return undefined;
  }
  return formatChainEntry(`${provider}/${successor}${profile}`, thinking, harness ?? null);
}

/**
 * The chain with superseded entries replaced, or undefined when nothing
 * changed. Duplicates the rewrite would create are dropped (first entry wins);
 * duplicates the operator wrote are left as they were. Same model on two
 * different harnesses stays two entries in order.
 */
export function supersedeChain(models: readonly string[]): string[] | undefined {
  let changed = false;
  const out: string[] = [];
  const seen = new Map<string, boolean>();
  for (const entry of models) {
    const replaced = supersedeChainEntry(entry);
    const next = replaced ?? entry;
    const key = chainEntryDedupeKey(next);
    const earlierWasRewritten = seen.get(key);
    if (earlierWasRewritten !== undefined) {
      if (replaced !== undefined || earlierWasRewritten) {
        changed = true;
        continue;
      }
      out.push(next);
      continue;
    }
    if (replaced !== undefined) {
      changed = true;
    }
    seen.set(key, replaced !== undefined);
    out.push(next);
  }
  return changed ? out : undefined;
}

/** The ref with superseded entries replaced, or undefined when it has no models or none changed. */
export function supersedeListRef(use: RoutingListRef): RoutingListRef | undefined {
  if (!("models" in use) || !Array.isArray(use.models)) {
    return undefined;
  }
  const models = supersedeChain(use.models);
  return models ? { ...use, models } : undefined;
}

let tableMigration: Promise<number> | null = null;

/**
 * Rewrite the routing table's chains (default, rules, lists) to their
 * successors. Concurrent triggers in this process share one run; the store
 * does the read and writes inside one immediate transaction, so a trigger from
 * another process waits and then finds nothing to change. Resolves how many
 * chains changed.
 */
export function migrateSupersededRoutingChains(): Promise<number> {
  tableMigration ??= rewriteStoredModelChains(supersedeChain)
    .then((changed) => {
      if (changed > 0) {
        log.info(`moved ${changed} routing chain(s) off superseded models onto their successors`);
      }
      return changed;
    })
    .finally(() => {
      tableMigration = null;
    });
  return tableMigration;
}

const inFlightSessionRoutes = new Set<string>();

/**
 * One chat's route named a superseded model: persist the successor chain for
 * that chat alone. Fire-and-forget from the resolve path, so a turn never
 * waits on it; the resolver already used the successor in memory. The write
 * is a compare-and-swap on the route as read, so an operator's change made in
 * between always wins. Returns the rewritten route, or undefined when there
 * was nothing to do.
 */
export function persistSupersededSessionRoute(sessionKey: string, use: RoutingListRef): RoutingListRef | undefined {
  const next = supersedeListRef(use);
  if (!next || inFlightSessionRoutes.has(sessionKey)) {
    return next;
  }
  inFlightSessionRoutes.add(sessionKey);
  void compareAndSwapSessionRoute(sessionKey, use, next)
    .then((replaced) => {
      if (replaced) {
        log.info(`moved chat ${sessionKey} off a superseded model onto its successor`);
      }
    })
    .catch((err) => {
      log.warn(
        `superseded-model update for chat ${sessionKey} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => {
      inFlightSessionRoutes.delete(sessionKey);
    });
  return next;
}
