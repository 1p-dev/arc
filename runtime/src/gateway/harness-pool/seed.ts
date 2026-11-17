/**
 * The upgrade to harness lists, once (`list.ts`): each harness's pool as it stood before it had a list of its own, kept
 * as its list, so an account that served a harness still serves it.
 *
 * Before, a harness's pool was the accounts routing offered for chat for each provider its rule's models name (else
 * its own provider), in the operator's order, less those parked or signed out for good. Kept, in that order: those
 * that cannot bill. Not kept: keys that bill, which reached a harness only while no plan account could serve it; from
 * now on such a key is in a pool only when someone puts it there with the operator's yes (Frank, 2026-11-17: "they
 * have to be put there by users"). The plan accounts of a harness's own family would join by themselves anyway:
 * keeping them keeps their order, and keeps a plan account of another provider the rule names (where Codex's rule names an Anthropic model, so its Claude sign-ins served Codex).
 *
 * FROZEN: the reading below is that build's (`readPoolStanding` before lists), copied here, since the live one now
 * reads the lists this writes. SAFE TO RUN TWICE: a harness that has a list is never written over, and once done the
 * mark stops it.
 */

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import { storedProfileCanBill } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isProfileInCooldown } from "../../agents/auth-profiles/usage.js";
import { knownHarnesses } from "../../agents/harness-model.js";
import { HARNESS_SCOPE_PREFIX } from "../../agents/harness-scope.js";
import { markHarnessPoolsSeeded, readHarnessPoolsSeededAt, readRoutingTable } from "../../agents/routing/store.js";
import { hasTerminalOAuthRefreshEvidence, isOperatorDisableActive } from "../../canon/availability.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readHarnessPoolRecord, writeHarnessPoolRecord } from "./list-store.js";
import type { HarnessPoolRecord } from "./list.js";
import { readHarnessPoolProviders } from "./providers.js";

const log = createSubsystemLogger("gateway/harness-pool");

export type HarnessPoolSeedDeps = {
  cfg?: PlayerOneConfig;
  now: number;
  store: () => AuthProfileStore;
  table: () => ModelRoutingConfig;
  /** The providers a harness's pool read before lists: its rule's models', else its own. */
  providers: (harness: string) => string[];
  seededAt: () => number | undefined;
  mark: (at: number) => void;
  read: (harness: string) => HarnessPoolRecord | undefined;
  write: (harness: string, record: HarnessPoolRecord) => void;
};

/** The harnesses a rule names by their routing scope (`harness:<name>`). */
function harnessesNamedByRules(table: ModelRoutingConfig): string[] {
  return (table.rules ?? []).flatMap((rule) =>
    rule.when.flatMap((predicate) =>
      predicate.provider !== "scope"
        ? []
        : (Array.isArray(predicate.value) ? predicate.value : [predicate.value])
            .filter((value): value is string => typeof value === "string" && value.startsWith(HARNESS_SCOPE_PREFIX))
            .map((value) => value.slice(HARNESS_SCOPE_PREFIX.length).trim().toLowerCase())
            .filter((name) => name.length > 0),
    ),
  );
}

/** One provider's pool as the build before lists read it (frozen). */
function poolBeforeLists(
  store: AuthProfileStore,
  provider: string,
  cfg: PlayerOneConfig | undefined,
  now: number,
): string[] {
  return resolveAuthProfileOrder({ cfg, store, provider, routableFor: "chat" }).filter(
    (profileId) =>
      !isOperatorDisableActive(store.operatorDisabled?.[profileId], now) &&
      !(
        isProfileInCooldown(store, profileId, now) &&
        hasTerminalOAuthRefreshEvidence(store.usageStats?.[profileId]?.oauthRefreshFailure)
      ),
  );
}

/** Give each harness with no list its pool as it stood. Returns the harnesses given one. */
export function seedHarnessPools(deps: HarnessPoolSeedDeps): string[] {
  if (deps.seededAt() !== undefined) {
    return [];
  }
  const store = deps.store();
  const seeded: string[] = [];
  for (const harness of [...new Set([...knownHarnesses(), ...harnessesNamedByRules(deps.table())])]) {
    if (deps.read(harness) !== undefined) {
      continue;
    }
    const accounts = [
      ...new Set(deps.providers(harness).flatMap((provider) => poolBeforeLists(store, provider, deps.cfg, deps.now))),
    ].filter((profileId) => !storedProfileCanBill(store, profileId));
    if (accounts.length === 0) {
      continue;
    }
    deps.write(harness, { accounts: accounts.map((profileId) => ({ profileId })) });
    seeded.push(harness);
  }
  deps.mark(deps.now);
  return seeded;
}

/** At boot. Swallows its own failures: a harness with no list still has its family's plan accounts. */
export function seedHarnessPoolsAtBoot(): void {
  try {
    const cfg = loadConfig();
    const seeded = seedHarnessPools({
      cfg,
      now: Date.now(),
      store: () => ensureAuthProfileStore(resolvePlayerOneCodingAgentDir()),
      table: readRoutingTable,
      providers: (harness) => readHarnessPoolProviders(harness, cfg),
      seededAt: readHarnessPoolsSeededAt,
      mark: markHarnessPoolsSeeded,
      read: readHarnessPoolRecord,
      write: writeHarnessPoolRecord,
    });
    if (seeded.length > 0) {
      log.info(`evt=harness-pools-seeded harnesses=${seeded.join(",")}`);
    }
  } catch (error) {
    log.warn(`evt=harness-pools-seed-failed error=${String(error)}`);
  }
}
