// Finding a settings swap: a boot that restored 1p.json from a backup although
// the config was not broken, only holding legacy entries the migration removes.
//
// 4.0.25's first boot read recovered from the backup ring on any invalid
// snapshot, and a retired key (the `sag` skill's entry, a provider's inline
// key, a voice key) reads as invalid until the legacy migration has run. The
// live file was swapped for an older backup and everything written since was
// lost; the original was kept beside it as 1p.json.broken.<stamp> (io-recovery.ts)
// and the swap was logged to config-recovery.log.
//
// The kept file is the evidence. A swap is offered for undoing only when that
// file parses, holds at least one legacy entry, and loads cleanly once the
// migration has run over it, in memory. A file broken any other way was a real
// recovery and is left alone, whatever else is true.
//
// Reads only: nothing here writes, and no value from the file leaves it, only
// byte counts, file names and legacy paths.

import nodeFs from "node:fs";
import path from "node:path";
import JSON5 from "json5";
import { RECOVERY_LOG_BASENAME } from "./io-recovery.js";
import { findLegacyConfigIssues } from "./legacy.js";
import { migrateLegacyConfig } from "./legacy-migrate.js";
import type { PlayerOneConfig } from "./types.js";

/** More than any config of ours holds: a larger file was not written by us. */
const MAX_KEPT_CONFIG_BYTES = 4 * 1024 * 1024;

export type SwappedSettings = {
  /** The kept original, beside the live config. */
  brokenPath: string;
  brokenName: string;
  /** The stamp in the kept file's name, which a backup of the live config is named after. */
  stamp: string;
  /** When the swap happened: the recovery record's time, else the kept file's name. */
  swappedAt: string;
  /** The kept original's size, and the live config's now. */
  brokenBytes: number;
  currentBytes: number;
  /** The backup the live file was restored from, when the recovery record names it. */
  restoredFrom?: string;
  /** The legacy entries the original held, by path. Never a value. */
  legacyPaths: string[];
  /** The original with its legacy entries migrated out, validated, ready to write. */
  migrated: PlayerOneConfig;
  /** The original as parsed, before the migration: what the retired-settings record reads. */
  parsed: unknown;
};

export type FindSwappedSettingsDeps = {
  fs?: typeof nodeFs;
};

type RecoveryRecordFields = { brokenName: string; ts?: string; reason?: string; restoredFrom?: string };

/** `1p.json.broken.2026-11-13T23-35-24-953Z` (or `...Z-1`): the stamp, and the time it spells. */
function readBrokenStamp(name: string, base: string): { stamp: string; at: string | null } | null {
  const prefix = `${base}.broken.`;
  if (!name.startsWith(prefix)) {
    return null;
  }
  const stamp = name.slice(prefix.length);
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-\d+)?$/.exec(stamp);
  return { stamp, at: match ? `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z` : null };
}

/** The recovery log's record for this kept file, if the log still has one. A bad line is skipped. */
function readRecoveryRecord(configDir: string, brokenName: string, fs: typeof nodeFs): RecoveryRecordFields | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(configDir, RECOVERY_LOG_BASENAME), "utf-8");
  } catch {
    return null;
  }
  let found: RecoveryRecordFields | null = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (typeof row.brokenPath === "string" && path.basename(row.brokenPath) === brokenName) {
        found = {
          brokenName,
          ...(typeof row.ts === "string" ? { ts: row.ts } : {}),
          ...(typeof row.reason === "string" ? { reason: row.reason } : {}),
          ...(typeof row.restoredFrom === "string" ? { restoredFrom: path.basename(row.restoredFrom) } : {}),
        };
      }
    } catch {
      // not a record of ours
    }
  }
  return found;
}

/**
 * The newest kept original, when it is the product of a settings swap that can
 * be undone; null when there is none, or when the newest recovery was for real
 * corruption (an older swap is not offered over a newer recovery), or when
 * anything about the files is not as expected. Never throws.
 */
export function findSwappedSettings(
  configPath: string,
  deps: FindSwappedSettingsDeps = {},
): SwappedSettings | null {
  const fs = deps.fs ?? nodeFs;
  try {
    const dir = path.dirname(configPath);
    const base = path.basename(configPath);
    const kept = fs
      .readdirSync(dir)
      .filter((name) => readBrokenStamp(name, base) !== null)
      .toSorted()
      .toReversed()[0];
    if (!kept) {
      return null;
    }
    const brokenPath = path.join(dir, kept);
    const { stamp, at } = readBrokenStamp(kept, base)!;

    // A recovery for a parse failure was real corruption. A record that is
    // gone (the log is best-effort) leaves the file to speak for itself.
    const record = readRecoveryRecord(dir, kept, fs);
    if (record?.reason !== undefined && !record.reason.startsWith("schema-invalid")) {
      return null;
    }

    const brokenStat = fs.statSync(brokenPath);
    const currentStat = fs.statSync(configPath);
    if (!brokenStat.isFile() || brokenStat.size > MAX_KEPT_CONFIG_BYTES || !currentStat.isFile()) {
      return null;
    }
    const brokenRaw = fs.readFileSync(brokenPath, "utf-8");
    if (brokenRaw === fs.readFileSync(configPath, "utf-8")) {
      return null;
    }

    const parsed: unknown = JSON5.parse(brokenRaw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    // Legacy entries, and nothing the migration cannot repair: the boot's own
    // test for leaving a config to its migration (io.ts, readGatewayBootConfigSnapshot).
    const legacy = findLegacyConfigIssues(parsed, parsed);
    if (legacy.length === 0) {
      return null;
    }
    const { config: migrated } = migrateLegacyConfig(parsed);
    if (!migrated) {
      return null;
    }
    const swappedAt = record?.ts ?? at ?? brokenStat.mtime.toISOString();
    return {
      brokenPath,
      brokenName: kept,
      stamp,
      swappedAt,
      brokenBytes: brokenStat.size,
      currentBytes: currentStat.size,
      ...(record?.restoredFrom ? { restoredFrom: record.restoredFrom } : {}),
      legacyPaths: legacy.map((issue) => issue.path),
      migrated,
      parsed,
    };
  } catch {
    return null;
  }
}
