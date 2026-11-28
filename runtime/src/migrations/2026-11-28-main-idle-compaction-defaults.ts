/**
 * Clear stored per-session idle compaction overrides on the `main` agent's
 * operator chats once, so they follow the built-in defaults (30% for operator
 * chats and the Admin Help chat, 60% for an arc's operator chat).
 *
 * WHY. Before idle compaction became the built-in default for the operator's
 * own chats, existing chats had `compaction.idle` written onto their session
 * rows (`{ enabled: true, percent: 30 }`, `{ enabled: true, percent: 60 }`,
 * etc.). Stored values override the built-in default, keeping those rows
 * pinned instead of following the system default (Frank, 28 Nov 2026: "can we
 * set all 'main' chats to idle compaction 30% (in the system i mean)", "this
 * should be a form of one-time migration i guess", "and ofc the admin chat",
 * "no, arc main operator chats should default to 60%").
 *
 * WHAT IT DOES. Takes a verified mode-600 snapshot backup of `sessions.db`
 * into `<state>/config-backups/sessions.db.pre-idle-defaults-<UTC>` during
 * `prepare` whenever at least one eligible row needs updating. Then scans the
 * `main` agent's rows in `sessions.db`, clears stored `compaction.idle` on
 * every row `isCompactionIdleOnByDefault` counts as the operator's own
 * (keeping any stored `trigger` or `summary` untouched), and logs each changed
 * session key without secrets or titles.
 *
 * WHAT IT DOES NOT. Touch sub-agents, ACP harnesses, scheduled runs, flow
 * runs, other agents' chats, or outside-driven `main` chats (HTTP API,
 * contacts' DMs, groups, A2A, MCP). Run again: the marker in `player_one_meta`
 * keeps any idle setting chosen afterwards intact.
 */

import fs from "node:fs";
import path from "node:path";
import { defaultCompactionIdlePercent, isCompactionIdleOnByDefault } from "../agents/compaction-settings.js";
import { applyCompactionSettingsPatch } from "../config/compaction-settings.js";
import { loadConfig } from "../config/io.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import {
  dbForEachEntry,
  dbUpsertEntry,
  resolveSessionsDbFilePath,
  sessionsDbReady,
} from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { PRE_MIGRATION_COPY_DIRNAME } from "../player-one-db/pre-migration-copy.js";
import { createSqliteSnapshot } from "../player-one-db/sqlite-snapshot.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import type { PlayerOneMigration, PlayerOneMigrationContext, PlayerOneMigrationLogger } from "./types.js";

export const MAIN_IDLE_COMPACTION_DEFAULTS_MIGRATION_ID = "2026-11-28-main-idle-compaction-defaults";
export const MAIN_IDLE_COMPACTION_BACKUP_PREFIX = "sessions.db.pre-idle-defaults-";

const PARTIAL_SUFFIX = ".partial";

type PreparedMainIdleDefaults = {
  pending: number;
  backupPath: string | null;
};

/** True when a session row stores any per-session `compaction.idle` block. */
export function hasStoredIdleCompaction(entry: Pick<SessionEntry, "compaction">): boolean {
  return entry.compaction?.idle !== undefined;
}

/**
 * Returns a shallow copy of `entry` with stored `compaction.idle` removed,
 * preserving `trigger`, `summary`, `updatedAt`, and every other field.
 */
export function clearStoredIdleCompaction(entry: SessionEntry): SessionEntry {
  const patched = applyCompactionSettingsPatch(entry.compaction, { idle: null });
  const next: SessionEntry = { ...entry };
  if (!patched.ok || patched.settings === undefined) {
    delete next.compaction;
  } else {
    next.compaction = patched.settings;
  }
  return next;
}

function isEligibleRow(sessionKey: string, entry: SessionEntry): boolean {
  return isCompactionIdleOnByDefault(sessionKey, entry) && hasStoredIdleCompaction(entry);
}

function removeCopyFiles(file: string, which: "sidecars" | "all"): void {
  for (const suffix of which === "all" ? ["", "-wal", "-shm"] : ["-wal", "-shm"]) {
    fs.rmSync(`${file}${suffix}`, { force: true });
  }
}

function stampOf(at: Date): string {
  return at.toISOString().replace(/[:.]/gu, "-");
}

async function backupSessionsDbBeforeMigration(
  dbFile: string,
  log: PlayerOneMigrationLogger,
  now: () => Date,
): Promise<string> {
  const resolvedDb = path.resolve(dbFile);
  const backupsDir = path.join(path.dirname(resolvedDb), PRE_MIGRATION_COPY_DIRNAME);
  const copyPath = path.join(backupsDir, `${MAIN_IDLE_COMPACTION_BACKUP_PREFIX}${stampOf(now())}`);
  const partialPath = path.join(backupsDir, `${MAIN_IDLE_COMPACTION_BACKUP_PREFIX}migration${PARTIAL_SUFFIX}`);
  try {
    fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
    removeCopyFiles(partialPath, "all");
    // Private from the first byte before the snapshot writes into it.
    fs.writeFileSync(partialPath, "", { mode: 0o600 });
    await createSqliteSnapshot(resolvedDb, partialPath, {
      integrityErrorMessage: "the sessions.db backup failed its integrity check",
    });
    removeCopyFiles(partialPath, "sidecars");
    fs.renameSync(partialPath, copyPath);
    const bytes = fs.statSync(copyPath).size;
    log.info(`evt=compaction_idle_defaults_backup path=${copyPath} bytes=${bytes}`);
    return copyPath;
  } catch (error) {
    try {
      removeCopyFiles(partialPath, "all");
    } catch {
      // Report the backup failure itself.
    }
    throw error;
  }
}

function readPrepared(context: PlayerOneMigrationContext): PreparedMainIdleDefaults | undefined {
  const value = context.prepared as PreparedMainIdleDefaults | undefined;
  if (!value || typeof value !== "object" || typeof value.pending !== "number") {
    return undefined;
  }
  if (value.backupPath !== null && typeof value.backupPath !== "string") {
    return undefined;
  }
  return value;
}

function resolveMainStorePath(): string {
  const cfg = loadConfig();
  return resolveStorePath(cfg.session?.store, { agentId: DEFAULT_AGENT_ID });
}

export function createMainIdleCompactionDefaultsMigration(
  deps: {
    storePath?: () => string;
    dbFilePath?: () => string;
    now?: () => Date;
  } = {},
): PlayerOneMigration {
  const getStorePath = deps.storePath ?? resolveMainStorePath;
  const getDbFilePath = deps.dbFilePath ?? resolveSessionsDbFilePath;
  const getNow = deps.now ?? (() => new Date());

  return {
    id: MAIN_IDLE_COMPACTION_DEFAULTS_MIGRATION_ID,
    introducedIn: "4.0.41",
    kind: "boot-once",
    prepare: async ({ log }): Promise<PreparedMainIdleDefaults> => {
      if (!sessionsDbReady()) {
        throw new Error("sessions.db is not available on this boot");
      }
      const storePath = getStorePath();
      let pending = 0;
      dbForEachEntry(storePath, (row) => {
        if (isEligibleRow(row.sessionKey, row.entry)) {
          pending += 1;
        }
      });
      if (pending === 0) {
        return { pending: 0, backupPath: null };
      }
      const dbFile = getDbFilePath();
      const backupPath =
        dbFile !== ":memory:" && fs.existsSync(dbFile)
          ? await backupSessionsDbBeforeMigration(dbFile, log, getNow)
          : null;
      return { pending, backupPath };
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        throw new Error("not prepared: sessions.db backup was not prepared on this boot");
      }
      if (!sessionsDbReady()) {
        throw new Error("sessions.db is not available on this boot");
      }
      const storePath = getStorePath();
      const toMigrate: Array<{ sessionKey: string; entry: SessionEntry }> = [];
      let skipped = 0;
      dbForEachEntry(storePath, (row) => {
        if (isEligibleRow(row.sessionKey, row.entry)) {
          toMigrate.push({ sessionKey: row.sessionKey, entry: row.entry });
        } else {
          skipped += 1;
        }
      });
      const dbFile = getDbFilePath();
      if (toMigrate.length > 0 && dbFile !== ":memory:" && fs.existsSync(dbFile)) {
        if (!prepared.backupPath || !fs.existsSync(prepared.backupPath)) {
          throw new Error("refusing to migrate sessions.db without its pre-migration backup");
        }
      }
      for (const { sessionKey, entry } of toMigrate) {
        const hadIdleEnabled = entry.compaction?.idle?.enabled;
        const hadIdlePercent = entry.compaction?.idle?.percent;
        const updated = clearStoredIdleCompaction(entry);
        if (!dbUpsertEntry(storePath, sessionKey, updated)) {
          throw new Error(`failed to write migrated session row: ${sessionKey}`);
        }
        const defaultIdlePercent = defaultCompactionIdlePercent(sessionKey, updated);
        context.log.info(
          `evt=compaction_idle_defaults_migrated session=${sessionKey} hadIdleEnabled=${String(hadIdleEnabled ?? "unset")} hadIdlePercent=${String(hadIdlePercent ?? "unset")} defaultIdlePercent=${defaultIdlePercent}`,
        );
      }
      context.log.info(
        `evt=compaction_idle_defaults_migration_complete migrated=${toMigrate.length} skipped=${skipped}`,
      );
    },
    verify: (context) => {
      if (!readPrepared(context)) {
        return false;
      }
      if (!sessionsDbReady()) {
        return false;
      }
      const storePath = getStorePath();
      let remaining = 0;
      dbForEachEntry(storePath, (row) => {
        if (isEligibleRow(row.sessionKey, row.entry)) {
          remaining += 1;
          return false;
        }
      });
      return remaining === 0;
    },
  };
}

export const migration: PlayerOneMigration = createMainIdleCompactionDefaultsMigration();
