/**
 * Plugin-sdk seam for the one-time filesystem migrations
 * (`src/migrations/filesystem-migrations.ts`).
 *
 * MIGRATION SEAM, TEMPORARY. It exists only so the consumers still inside the
 * plugin can reach code that now lives in the runtime, and it is deleted in the
 * commit that moves the last of them. Not public plugin API.
 *
 * TWO consumers now -- `auth-profiles-link.ts` became a runtime module in
 * chunk 11 and imports this directly -- and the second is why the seam is
 * unusual:
 *   - `plugin/src/operator-channel-store.ts` (chunk 16) -- `writeJsonFileAtomic`
 *     alone;
 *   - `ops/deploy/docker-setup.mjs` -- the CONTAINER PRE-FLIGHT script. It
 *     is not part of the plugin bundle: `ops/deploy/start.sh` runs it as a
 *     plain node script before the runtime starts, from
 *     `/app/team-orchestration/scripts/`. It resolves this subpath natively
 *     through the image's `node_modules/player-one -> /app` symlink (Dockerfile), so
 *     the seam has to be reachable by bare specifier and not only by the
 *     bundler. It does not run on a bare-metal install at all.
 *
 * `mergeAuthProfileStores` and `recoverMissingFilesystemEntries` are
 * deliberately NOT exported: no plugin consumer calls them, and exporting them
 * would keep a dead edge alive after the three above have moved. The runtime's
 * own suite reaches them directly.
 */

export {
  centraliseAuthProfileFile,
  copyFileAtomicMissingOnly,
  migrateDirectoryToSymlink,
  normaliseCanonicalAuthProfileStore,
  reconcileCanonicalAuthProfileStore,
  replacePathWithSymlink,
  runOneTimeFilesystemRecovery,
  writeJsonFileAtomic,
} from "../migrations/filesystem-migrations.js";

export type {
  AuthStoreMigrationCollision,
  FilesystemRecoveryEntry,
  FilesystemRecoveryStats,
} from "../migrations/filesystem-migrations.js";
