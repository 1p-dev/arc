import fs from "node:fs/promises";
import path from "node:path";
import { isSamePath } from "../canon/paths.js";
import { resolveConfigPath, resolveStateDir } from "../config/paths.js";

export { createAsyncLock, readJsonFile, writeJsonAtomic } from "./json-files.js";

/** Missing files and invalid JSON return `null`; any other read error is retried once, then thrown. */
export async function readJsonFileStrict<T>(filePath: string): Promise<T | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return null;
      }
      if (attempt >= 1) {
        throw error;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50);
      });
    }
  }
}

export function resolvePairingPaths(baseDir: string | undefined, subdir: string) {
  const root = baseDir ?? resolveStateDir();
  const dir = path.join(root, subdir);
  return {
    dir,
    pendingPath: path.join(dir, "pending.json"),
    pairedPath: path.join(dir, "paired.json"),
    // [patch:g1] deviceIds an operator has revoked. The bootstrap auto-approve
    // path refuses these so a revoked device cannot silently re-pair.
    revokedPath: path.join(dir, "revoked.json"),
  };
}

/** Far longer than any write takes, so nobody is still writing a copy this old. */
const OLD_COPY_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const UUID_PATTERN = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
/**
 * The names the writers give the copy of a store's `<name>.json`: `<name>.json.<uuid>.tmp` (`writeTextAtomic`,
 * json-files.ts) and `<name>.json.tmp-<pid>-<n>` (`writeTextFileAtomicSync`, json-file.ts).
 */
const COPY_NAME = /^[a-z]+(?:-[a-z]+)*\.json\.(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp|tmp-[0-9]+-[0-9]+)$/;

/** Temporary copies written beside state files outside the pairing folders. */
const STATE_ROOT_COPY_NAME = new RegExp(
  `^(?:node\\.json\\.${UUID_PATTERN}\\.tmp|\\.?[a-z0-9]+(?:-[a-z0-9]+)*\\.json(?:\\.previous)?\\.[0-9]+\\.${UUID_PATTERN}\\.tmp)$`,
);
const CLI_CREDENTIAL_COPY_NAME = new RegExp(`^gateway-cli-token\\.${UUID_PATTERN}\\.tmp$`);
const RCLONE_CONFIG_COPY_NAME = new RegExp(`^rclone\\.conf\\.${UUID_PATTERN}\\.tmp$`);
const APNS_STATE_COPY_NAME = new RegExp(`^apns-registrations\\.json\\.${UUID_PATTERN}\\.tmp$`);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

async function removeOldMatchingCopies(dir: string, pattern: RegExp, newestToGo: number): Promise<number> {
  let removed = 0;
  for (const name of await fs.readdir(dir).catch((): string[] => [])) {
    if (!pattern.test(name)) {
      continue;
    }
    const file = path.join(dir, name);
    try {
      const stat = await fs.lstat(file);
      if (stat.isFile() && stat.mtimeMs <= newestToGo) {
        await fs.unlink(file);
        removed += 1;
      }
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  return removed;
}

/**
 * Removes the temporary copies in a pairing store's folder that a process stopped between writing one and renaming it
 * left behind. Every file of the store counts, not only the three lists above: the sessions, bootstrap and push files
 * are written the same way. A file added later is covered if one of the writers named at `COPY_NAME` writes it and its
 * name is lower-case words joined by hyphens.
 *
 * Only one of the two names holds a process id, and an id is used again, so age decides: a day or more. Only a regular
 * file with exactly such a name goes. What cannot be read or removed stays. Returns how many went.
 */
export async function removeOldPairingCopies(
  subdir: string,
  params: { baseDir?: string; nowMs?: number } = {},
): Promise<number> {
  const { dir } = resolvePairingPaths(params.baseDir, subdir);
  const newestToGo = (params.nowMs ?? Date.now()) - OLD_COPY_MIN_AGE_MS;
  return await removeOldMatchingCopies(dir, COPY_NAME, newestToGo);
}

/**
 * Removes day-old temporary copies left by atomic writes for state files outside the pairing folders:
 * `node.json` and gateway config copies in the state folder (or the configured config folder),
 * `credentials/gateway-cli-token`, `rclone/rclone.conf`, and `push/apns-registrations.json`.
 *
 * Only regular files matching the writers' temporary naming patterns and at least a day old are removed;
 * links, directories, live files, backups, and anything that cannot be read or removed stay. Returns how many went.
 */
export async function removeOldStateCopies(
  params: { baseDir?: string; configPath?: string; nowMs?: number } = {},
): Promise<number> {
  const root = params.baseDir ?? resolveStateDir();
  const newestToGo = (params.nowMs ?? Date.now()) - OLD_COPY_MIN_AGE_MS;
  const targets: Array<{ dir: string; pattern: RegExp }> = [
    { dir: root, pattern: STATE_ROOT_COPY_NAME },
    { dir: path.join(root, "credentials"), pattern: CLI_CREDENTIAL_COPY_NAME },
    { dir: path.join(root, "rclone"), pattern: RCLONE_CONFIG_COPY_NAME },
    { dir: path.join(root, "push"), pattern: APNS_STATE_COPY_NAME },
  ];
  const configPath = params.configPath ?? (params.baseDir ? undefined : resolveConfigPath(process.env, root));
  if (configPath) {
    const configDir = path.dirname(configPath);
    const configBase = path.basename(configPath);
    if (configBase) {
      const configCopyPattern = new RegExp(
        `^\\.?${escapeRegExp(configBase)}(?:\\.previous)?\\.[0-9]+\\.${UUID_PATTERN}\\.tmp$`,
      );
      if (
        !isSamePath(configDir, root) ||
        !STATE_ROOT_COPY_NAME.test(`${configBase}.1.00000000-0000-0000-0000-000000000000.tmp`)
      ) {
        targets.push({ dir: configDir, pattern: configCopyPattern });
      }
    }
  }
  let removed = 0;
  for (const target of targets) {
    removed += await removeOldMatchingCopies(target.dir, target.pattern, newestToGo);
  }
  return removed;
}

export function pruneExpiredPending<T extends { ts: number }>(
  pendingById: Record<string, T>,
  nowMs: number,
  ttlMs: number,
) {
  for (const [id, req] of Object.entries(pendingById)) {
    if (nowMs - req.ts > ttlMs) {
      delete pendingById[id];
    }
  }
}

export type PendingPairingRequestResult<TPending> = {
  status: "pending";
  request: TPending;
  created: boolean;
};

export async function upsertPendingPairingRequest<TPending extends { requestId: string }>(params: {
  pendingById: Record<string, TPending>;
  isExisting: (pending: TPending) => boolean;
  createRequest: (isRepair: boolean) => TPending;
  isRepair: boolean;
  persist: () => Promise<void>;
}): Promise<PendingPairingRequestResult<TPending>> {
  const existing = Object.values(params.pendingById).find(params.isExisting);
  if (existing) {
    return { status: "pending", request: existing, created: false };
  }

  const request = params.createRequest(params.isRepair);
  params.pendingById[request.requestId] = request;
  await params.persist();
  return { status: "pending", request, created: true };
}
