/**
 * The name a migration's marker has in `easy_meta`.
 *
 * Its own module so a migration can ask whether another one has run (the
 * Branding cleanup waits for the operator card move) without importing the
 * runner, which imports the registry, which imports that migration. Reading a
 * marker is anybody's; only the runner writes one (`marker-writers.test.ts`).
 */

/**
 * Every marker the runner writes carries this prefix, in `easy_meta` and
 * nowhere else. The prefix is what makes a marker attributable: a key without it
 * belongs to some other mechanism (a schema version, a sweep cursor), and a key
 * with it was written here.
 */
export const EASY_MIGRATION_MARKER_PREFIX = "easy_migration:";

/** `easy_meta` key for one migration's marker. */
export function easyMigrationMarkerKey(id: string): string {
  return `${EASY_MIGRATION_MARKER_PREFIX}${id}`;
}
