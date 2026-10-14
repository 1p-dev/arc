import fs from "node:fs";
import type { SsrFPolicy } from "../../runtime-api.js";
import { MatrixClient } from "../sdk.js";
import { resolveValidatedMatrixHomeserverUrl } from "./config.js";
import { ensureMatrixSdkLoggingConfigured } from "./logging.js";
import { maybeMigrateLegacyStorage, resolveMatrixStoragePaths, writeStorageMeta } from "./storage.js";

/**
 * Prefix of the IndexedDB databases rust-crypto keeps this account's keys in.
 * A held stored format (operator ruling 45): the on-disk snapshot the stores
 * are restored from files each database under this name, so a new spelling
 * would open empty stores and the next snapshot would drop every room key. It
 * keeps its first spelling for everyone, new installs included. A copy of the
 * canon's `MATRIX_CRYPTO_DATABASE_PREFIX`, pinned by
 * `src/canon/held-stored-formats.test.ts`.
 */
export const MATRIX_CRYPTO_DATABASE_PREFIX = "openclaw-matrix-";

export async function createMatrixClient(params: {
  homeserver: string;
  userId?: string;
  accessToken: string;
  password?: string;
  deviceId?: string;
  encryption?: boolean;
  localTimeoutMs?: number;
  initialSyncLimit?: number;
  accountId?: string | null;
  autoBootstrapCrypto?: boolean;
  allowPrivateNetwork?: boolean;
  ssrfPolicy?: SsrFPolicy;
}): Promise<MatrixClient> {
  ensureMatrixSdkLoggingConfigured();
  const env = process.env;
  const homeserver = await resolveValidatedMatrixHomeserverUrl(params.homeserver, {
    allowPrivateNetwork: params.allowPrivateNetwork,
  });
  const userId = params.userId?.trim() || "unknown";
  const matrixClientUserId = params.userId?.trim() || undefined;

  const storagePaths = resolveMatrixStoragePaths({
    homeserver,
    userId,
    accessToken: params.accessToken,
    accountId: params.accountId,
    deviceId: params.deviceId,
    env,
  });
  await maybeMigrateLegacyStorage({
    storagePaths,
    env,
  });
  fs.mkdirSync(storagePaths.rootDir, { recursive: true });

  writeStorageMeta({
    storagePaths,
    homeserver,
    userId,
    accountId: params.accountId,
    deviceId: params.deviceId,
  });

  const cryptoDatabasePrefix = `${MATRIX_CRYPTO_DATABASE_PREFIX}${storagePaths.accountKey}-${storagePaths.tokenHash}`;

  return new MatrixClient(homeserver, params.accessToken, undefined, undefined, {
    userId: matrixClientUserId,
    password: params.password,
    deviceId: params.deviceId,
    encryption: params.encryption,
    localTimeoutMs: params.localTimeoutMs,
    initialSyncLimit: params.initialSyncLimit,
    storagePath: storagePaths.storagePath,
    recoveryKeyPath: storagePaths.recoveryKeyPath,
    idbSnapshotPath: storagePaths.idbSnapshotPath,
    cryptoDatabasePrefix,
    autoBootstrapCrypto: params.autoBootstrapCrypto,
    ssrfPolicy: params.ssrfPolicy,
  });
}
