import type { OpenClawConfig } from "../../config/config.js";
import { getRuntimeConfigSnapshot } from "../../config/io.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { seedProvidersStore } from "./seed.js";
import { markProvidersStoreMigrated, providersStoreMigratedFrom } from "./store.js";

const log = createSubsystemLogger("providers-store");

/**
 * One-shot, fail-open seeding of provider CONNECTION from openclaw.json into the
 * gateway-owned providers store. Mirrors the Model Router's
 * migrateLegacyRoutingIntoStore exactly: the GATEWAY seeds its store and stamps
 * a `migratedFrom` marker; it does NOT write the config. The orchestration
 * plugin's boot step removes the now-redundant `models.providers` connection
 * blocks through its atomic config writer once the marker is visible (gated, so
 * a block is never removed before the store holds it).
 *
 * Behaviour-neutral: the connection overlay does config-wins, so the seeded
 * connections change nothing until the plugin scrub removes the config copy.
 * Run-once via the marker; seeding itself is idempotent (skips ids already in
 * the store), so an operator who populated providers directly via the RPC is
 * never overwritten. Fail-open: any error leaves the store untouched and the
 * connection stays in config -- the gateway must boot regardless.
 *
 * Designed to run from gateway boot beside initModelRouter (gateway-only: only
 * the gateway may seed, so CLI tooling / unit tests resolving synthetic configs
 * never write a developer's real providers.db).
 */
export function migrateProvidersStore(cfg: OpenClawConfig): {
  migrated: boolean;
  seeded: string[];
  reason?: string;
} {
  try {
    if (providersStoreMigratedFrom()) {
      return { migrated: false, seeded: [], reason: "already-migrated" };
    }
    const result = seedProvidersStore(cfg);
    // Stamp the marker even when there was nothing to seed (an instance with no
    // configured providers is still "migrated" -- the scrub has nothing to do
    // and we must not re-check every boot).
    markProvidersStoreMigrated("models.providers");
    log.info(
      `seeded providers store from config (${result.seeded.length} seeded, ${result.skipped.length} already present)`,
    );
    return { migrated: true, seeded: result.seeded };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`providers store seeding failed (continuing; connection stays in config): ${message}`);
    return { migrated: false, seeded: [], reason: "error" };
  }
}

/**
 * Seed after a store that failed to open comes back (#585).
 *
 * A first boot whose open failed skipped the seed entirely: every write threw
 * "providers store unavailable", so nothing was written, and
 * `markProvidersStoreMigrated` threw too, leaving the marker absent. #561 then
 * lets the next cache flush reopen the store -- and on a fresh instance that
 * store is EMPTY. The instance serves an empty provider list, from a store that
 * now reports healthy, until the next restart re-runs boot's seed. The failure
 * notice says the store "retries by itself on the next model or provider cache
 * flush"; without this the retry recovers the connection and not the contents.
 *
 * The idempotency gate is the MIGRATION MARKER, not "seed if the store is
 * empty". An operator who deleted every provider row has an empty store that
 * must stay empty; the marker is what distinguishes "never seeded" from "seeded
 * and then emptied on purpose". migrateProvidersStore already early-returns on
 * the marker and seedProvidersStore is insert-only, so calling this on a store
 * that was seeded normally does nothing.
 *
 * Config comes from the runtime snapshot because the flush seam carries none.
 * A null snapshot (very early boot) means skip: boot's own seed still runs.
 */
export function seedProvidersStoreAfterRecovery(cfg?: OpenClawConfig): void {
  const config = cfg ?? getRuntimeConfigSnapshot();
  if (!config) {
    return;
  }
  const result = migrateProvidersStore(config);
  if (result.migrated) {
    log.info(
      `providers store recovered and seeded (${result.seeded.length} from config)`,
    );
  }
}
