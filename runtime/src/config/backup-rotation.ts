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
export const CONFIG_GOOD_BACKUP_TIERS = {
  /** Every dated copy from the last N days. */
  days: 5,
  /** Then the newest copy in each of the last N ISO weeks. */
  weeks: 4,
  /** Then the newest copy in each of the last N months. */
  months: 12,
} as const;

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
 * A word on "good". This copies the config the running runtime had already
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

  const keep = selectDatedBackupsToKeep(
    existing.map((name) => name.slice(prefix.length)),
    params.now ?? new Date(),
  );
  for (const name of existing) {
    if (keep.has(name.slice(prefix.length))) continue;
    await ioFs.unlink(path.join(dir, name)).catch(() => {
      // best-effort
    });
  }
}

function isoWeekKey(date: Date): string {
  // ISO-8601 week: Thursday decides the year, weeks start Monday.
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNumber = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dayNumber + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const firstDayNumber = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNumber + 3);
  const week = 1 + Math.round((d.getTime() - firstThursday.getTime()) / (7 * 86_400_000));
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * Grandfather-father-son over the dated copies: dense for the last week, then
 * one a week, then one a month. A fault noticed the same day is covered by the
 * daily tier; one that has been quietly wrong for a month is covered by the
 * monthly tier, which is the case a fixed-size ring can never serve.
 *
 * Pure so the policy can be reasoned about on its own. Input and output are
 * bare `YYYY-MM-DD` stamps.
 */
export function selectDatedBackupsToKeep(stamps: readonly string[], now: Date): Set<string> {
  const keep = new Set<string>();
  const dated = stamps
    .filter((stamp) => /^\d{4}-\d{2}-\d{2}$/.test(stamp))
    .map((stamp) => ({ stamp, date: new Date(`${stamp}T00:00:00.000Z`) }))
    .filter((entry) => !Number.isNaN(entry.date.getTime()) && entry.stamp === toStamp(entry.date))
    // Newest first, so the first copy seen in a bucket is the one kept.
    .toSorted((a, b) => b.stamp.localeCompare(a.stamp));

  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

  // Each tier has its own budget and its own buckets. A week already covered
  // by the daily tier is not worth a weekly slot, and likewise for months.
  const coveredWeeks = new Set<string>();
  const coveredMonths = new Set<string>();
  const weekly = new Set<string>();
  const monthly = new Set<string>();

  for (const { stamp, date } of dated) {
    const week = isoWeekKey(date);
    const month = stamp.slice(0, 7);
    const ageDays = Math.floor((midnight - date.getTime()) / 86_400_000);

    if (ageDays < CONFIG_GOOD_BACKUP_TIERS.days) {
      keep.add(stamp);
      coveredWeeks.add(week);
      coveredMonths.add(month);
      continue;
    }
    if (!coveredWeeks.has(week) && weekly.size < CONFIG_GOOD_BACKUP_TIERS.weeks) {
      keep.add(stamp);
      weekly.add(week);
      coveredWeeks.add(week);
      coveredMonths.add(month);
      continue;
    }
    if (!coveredMonths.has(month) && monthly.size < CONFIG_GOOD_BACKUP_TIERS.months) {
      keep.add(stamp);
      monthly.add(month);
      coveredMonths.add(month);
    }
  }
  return keep;
}

/** Round-trips a Date to the stamp form, so "2026-13-45" is rejected. */
function toStamp(date: Date): string {
  return date.toISOString().slice(0, 10);
}
