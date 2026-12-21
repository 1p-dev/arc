/**
 * The account-places-per-kind migration's id, in a module of its own.
 *
 * The auth store's sidecar asks whether that migration has run. Importing the
 * migration itself would pull it into the static graph, and it loads the auth
 * store and routability through `await import()`: the build refuses a dynamic
 * import of a module that is also imported statically. This leaf has no imports.
 */
export const ACCOUNT_PLACES_PER_KIND_MIGRATION_ID = "2026-11-14-account-places-per-kind";
