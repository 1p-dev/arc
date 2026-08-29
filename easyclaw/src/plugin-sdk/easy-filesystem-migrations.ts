/**
 * Plugin-sdk seam for the one-time filesystem migrations
 * (`src/migrations/filesystem-migrations.ts`).
 *
 * MIGRATION SEAM, TEMPORARY. It exists only so the consumers still inside the
 * plugin can reach code that now lives in the gateway, and it is deleted in the
 * commit that moves the last of them. Not public plugin API.
 *
 * Three consumers, and the third is why this seam is unusual:
 *   - `plugin/src/auth-profiles-link.ts` (chunk 11) -- the auth-store symlink
 *     centralisation;
 *   - `plugin/src/operator-channel-store.ts` (chunk 16) -- `writeJsonFileAtomic`
 *     alone;
 *   - `plugin/scripts/docker-setup.mjs` -- the CONTAINER PRE-FLIGHT script. It
 *     is not part of the plugin bundle: `ops/deploy/start.sh` runs it as a
 *     plain node script before the gateway starts, from
 *     `/app/team-orchestration/scripts/`. It resolves this subpath natively
 *     through the image's `node_modules/easy -> /app` symlink (Dockerfile), so
 *     the seam has to be reachable by bare specifier and not only by the
 *     bundler. It does not run on a bare-metal install at all.
 *
 * `mergeAuthProfileStores` and `recoverMissingFilesystemEntries` are
 * deliberately NOT exported: no plugin consumer calls them, and exporting them
 * would keep a dead edge alive after the three above have moved. The gateway's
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
