import type { OpenClawConfig } from "../../config/config.js";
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
