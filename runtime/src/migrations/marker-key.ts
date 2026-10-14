/**
 * The name a migration's marker has in `player_one_meta`.
 *
 * Its own module so a migration can ask whether another one has run (the
 * Branding cleanup waits for the operator card move) without importing the
 * runner, which imports the registry, which imports that migration. Reading a
 * marker is anybody's; only the runner writes one (`marker-writers.test.ts`).
 */

/**
 * Every marker the runner writes carries this prefix, in `player_one_meta` and
 * nowhere else. The prefix is what makes a marker attributable: a key without it
 * belongs to some other mechanism (a schema version, a sweep cursor), and a key
 * with it was written here.
 */
export const PLAYER_ONE_MIGRATION_MARKER_PREFIX = "player_one_migration:";

/** `player_one_meta` key for one migration's marker. */
export function playerOneMigrationMarkerKey(id: string): string {
  return `${PLAYER_ONE_MIGRATION_MARKER_PREFIX}${id}`;
}
