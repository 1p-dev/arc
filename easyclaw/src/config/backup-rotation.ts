import path from "node:path";

export const CONFIG_BACKUP_COUNT = 5;

export interface BackupRotationFs {
  unlink: (path: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  chmod?: (path: string, mode: number) => Promise<void>;
  readdir?: (path: string) => Promise<string[]>;
}

export interface BackupMaintenanceFs extends BackupRotationFs {
  copyFile: (from: string, to: string) => Promise<void>;
}

export async function rotateConfigBackups(
  configPath: string,
  ioFs: BackupRotationFs,
): Promise<void> {
  if (CONFIG_BACKUP_COUNT <= 1) {
    return;
  }
  const backupBase = `${configPath}.bak`;
  const maxIndex = CONFIG_BACKUP_COUNT - 1;
  await ioFs.unlink(`${backupBase}.${maxIndex}`).catch(() => {
    // best-effort
  });
  for (let index = maxIndex - 1; index >= 1; index -= 1) {
    await ioFs.rename(`${backupBase}.${index}`, `${backupBase}.${index + 1}`).catch(() => {
      // best-effort
    });
  }
  await ioFs.rename(backupBase, `${backupBase}.1`).catch(() => {
    // best-effort
  });
}

/**
 * Harden file permissions on all .bak files in the rotation ring.
 * copyFile does not guarantee permission preservation on all platforms
 * (e.g. Windows, some NFS mounts), so we explicitly chmod each backup
 * to owner-only (0o600) to match the main config file.
 */
export async function hardenBackupPermissions(
  configPath: string,
  ioFs: BackupRotationFs,
): Promise<void> {
  if (!ioFs.chmod) {
    return;
  }
  const backupBase = `${configPath}.bak`;
  // Harden the primary .bak
  await ioFs.chmod(backupBase, 0o600).catch(() => {
    // best-effort
  });
  // Harden numbered backups
  for (let i = 1; i < CONFIG_BACKUP_COUNT; i++) {
    await ioFs.chmod(`${backupBase}.${i}`, 0o600).catch(() => {
      // best-effort
    });
  }
}

/**
 * Remove orphan .bak files that fall outside the managed rotation ring.
 * These can accumulate from interrupted writes, manual copies, or PID-stamped
 * backups (e.g. openclaw.json.bak.1772352289, openclaw.json.bak.before-marketing).
 *
 * Only files matching `<configBasename>.bak.*` are considered; the primary
 * `.bak` and numbered `.bak.1` through `.bak.{N-1}` are preserved.
 */
export async function cleanOrphanBackups(
  configPath: string,
  ioFs: BackupRotationFs,
): Promise<void> {
  if (!ioFs.readdir) {
    return;
  }
  const dir = path.dirname(configPath);
  const base = path.basename(configPath);
  const bakPrefix = `${base}.bak.`;

  // Build the set of valid numbered suffixes: "1", "2", ..., "{N-1}"
  const validSuffixes = new Set<string>();
  for (let i = 1; i < CONFIG_BACKUP_COUNT; i++) {
    validSuffixes.add(String(i));
  }

  let entries: string[];
  try {
    entries = await ioFs.readdir(dir);
  } catch {
    return; // best-effort
  }

  for (const entry of entries) {
    if (!entry.startsWith(bakPrefix)) {
      continue;
    }
    const suffix = entry.slice(bakPrefix.length);
    if (validSuffixes.has(suffix)) {
      continue;
    }
    // This is an orphan — remove it
    await ioFs.unlink(path.join(dir, entry)).catch(() => {
      // best-effort
    });
  }
}

/**
 * Run the full backup maintenance cycle around config writes.
 * Order matters: rotate ring -> create new .bak -> harden modes -> prune orphan .bak.* files.
 */
export async function maintainConfigBackups(
  configPath: string,
  ioFs: BackupMaintenanceFs,
): Promise<void> {
  await rotateConfigBackups(configPath, ioFs);
  await ioFs.copyFile(configPath, `${configPath}.bak`).catch(() => {
    // best-effort
  });
  await hardenBackupPermissions(configPath, ioFs);
  await cleanOrphanBackups(configPath, ioFs);
}

/** How many dated known-good copies to keep alongside the rotation ring. */
export const CONFIG_GOOD_BACKUP_COUNT = 4;

/** Marker for a retained copy: `openclaw.json.good.2026-08-19`. */
const GOOD_BACKUP_MARKER = ".good.";

function goodBackupDateStamp(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Keep a small set of DATED copies of the config, one per calendar day.
 *
 * The `.bak` ring rotates on every write, so its depth is measured in writes
 * rather than in time. A config is written several times per boot, so a night
 * of restarts is enough to push every good copy off the end of the ring. That
 * is what turned the 2026-08-19 secret-reference corruption into an outage:
 * six backups existed and all six were copies of the damage, so recovery came
 * from an unrelated `.broken` file left over from the previous day.
 *
 * Writing at most once per day makes the depth immune to write churn: four
 * copies are four days, however busy the instance has been.
 *
 * A word on "good". This copies the config the running gateway had already
 * loaded, which is a stronger claim than "it parsed" but weaker than "every
 * secret in it resolves" -- the corruption that motivated this was perfectly
 * valid on its face. The value here is time-depth, not verification: a copy
 * from before yesterday is what you actually want when today went wrong.
 */
export async function retainDatedConfigBackup(params: {
  configPath: string;
  ioFs: BackupMaintenanceFs;
  now?: Date;
}): Promise<void> {
  const { configPath, ioFs } = params;
  const stamp = goodBackupDateStamp(params.now ?? new Date());
  const target = `${configPath}${GOOD_BACKUP_MARKER}${stamp}`;

  const dir = path.dirname(configPath);
  const base = path.basename(configPath);
  const prefix = `${base}${GOOD_BACKUP_MARKER}`;

  let entries: string[] = [];
  if (ioFs.readdir) {
    entries = await ioFs.readdir(dir).catch(() => [] as string[]);
  }
  const existing = entries.filter((name) => name.startsWith(prefix)).toSorted();

  // One per day. Today's copy is the predecessor of the first write of the
  // day, so later writes leave it alone.
  if (!existing.includes(`${base}${GOOD_BACKUP_MARKER}${stamp}`)) {
    try {
      await ioFs.copyFile(configPath, target);
      await ioFs.chmod?.(target, 0o600);
      existing.push(`${base}${GOOD_BACKUP_MARKER}${stamp}`);
      existing.sort();
    } catch {
      // Best effort: never let retention failure block a config write.
      return;
    }
  }

  // Oldest first by sort order, since the stamp is ISO.
  const surplus = existing.length - CONFIG_GOOD_BACKUP_COUNT;
  for (let index = 0; index < surplus; index += 1) {
    await ioFs.unlink(path.join(dir, existing[index])).catch(() => {
      // best-effort
    });
  }
}
