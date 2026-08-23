/**
 * Config preflight for the invalid-config startup path. Named doctor-* but NOT part
 * of the doctor command, which was disabled in 002d343cf: this outlives the
 * disablement. Imported dynamically by cli/program/config-guard.ts, which runs it
 * before commands that may mutate state. Do not delete it with the doctor tree.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../config/config.js";
import { readConfigFileSnapshot } from "../config/config.js";
import { formatConfigIssueLines } from "../config/issue-format.js";
import { note } from "../terminal/note.js";
import { resolveHomeDir } from "../utils.js";
import { scanOrphanedAccountSessions } from "../config/sessions/orphaned-account-scan.js";
import { formatOrphanedAccountSessionsNote } from "../routing/orphaned-account-sessions.js";
import { noteIncludeConfinementWarning } from "./doctor-config-analysis.js";

async function maybeMigrateLegacyConfig(): Promise<string[]> {
  const changes: string[] = [];
  const home = resolveHomeDir();
  if (!home) {
    return changes;
  }

  const targetDir = path.join(home, ".openclaw");
  const targetPath = path.join(targetDir, "openclaw.json");
  try {
    await fs.access(targetPath);
    return changes;
  } catch {
    // missing config
  }

  const legacyCandidates = [
    path.join(home, ".clawdbot", "clawdbot.json"),
    path.join(home, ".moldbot", "moldbot.json"),
  ];

  let legacyPath: string | null = null;
  for (const candidate of legacyCandidates) {
    try {
      await fs.access(candidate);
      legacyPath = candidate;
      break;
    } catch {
      // continue
    }
  }
  if (!legacyPath) {
    return changes;
  }

  await fs.mkdir(targetDir, { recursive: true });
  try {
    await fs.copyFile(legacyPath, targetPath, fs.constants.COPYFILE_EXCL);
    changes.push(`Migrated legacy config: ${legacyPath} -> ${targetPath}`);
  } catch {
    // If it already exists, skip silently.
  }

  return changes;
}

export type DoctorConfigPreflightResult = {
  snapshot: Awaited<ReturnType<typeof readConfigFileSnapshot>>;
  baseConfig: OpenClawConfig;
};

export async function runDoctorConfigPreflight(
  options: {
    migrateState?: boolean;
    migrateLegacyConfig?: boolean;
    invalidConfigNote?: string | false;
  } = {},
): Promise<DoctorConfigPreflightResult> {
  if (options.migrateState !== false) {
    const { autoMigrateLegacyStateDir } = await import("./doctor-state-migrations.js");
    const stateDirResult = await autoMigrateLegacyStateDir({ env: process.env });
    if (stateDirResult.changes.length > 0) {
      note(stateDirResult.changes.map((entry) => `- ${entry}`).join("\n"), "Doctor changes");
    }
    if (stateDirResult.warnings.length > 0) {
      note(stateDirResult.warnings.map((entry) => `- ${entry}`).join("\n"), "Doctor warnings");
    }
  }

  if (options.migrateLegacyConfig !== false) {
    const legacyConfigChanges = await maybeMigrateLegacyConfig();
    if (legacyConfigChanges.length > 0) {
      note(legacyConfigChanges.map((entry) => `- ${entry}`).join("\n"), "Doctor changes");
    }
  }

  const snapshot = await readConfigFileSnapshot();
  const invalidConfigNote =
    options.invalidConfigNote ?? "Config invalid; doctor will run with best-effort config.";
  if (
    invalidConfigNote &&
    snapshot.exists &&
    !snapshot.valid &&
    snapshot.legacyIssues.length === 0
  ) {
    note(invalidConfigNote, "Config");
    noteIncludeConfinementWarning(snapshot);
  }

  const warnings = snapshot.warnings ?? [];
  if (warnings.length > 0) {
    note(formatConfigIssueLines(warnings, "-").join("\n"), "Config warnings");
  }

  // #566. Reported here because this is the only live path an operator crosses
  // after hand-editing config: there is no rename operation to hook, so the
  // earliest moment anything can notice is the next command they run. Wrapped
  // because a warning is never worth failing a command over.
  try {
    const scan = await scanOrphanedAccountSessions({ channels: snapshot.config?.channels });
    const orphanedNote = formatOrphanedAccountSessionsNote(scan.orphaned);
    if (orphanedNote) {
      note(orphanedNote, "Channel accounts");
    } else if (!scan.sessionStoreFound) {
      // Never silent about not having checked. The first version of this could
      // not read a SQLite store and said nothing, which is what a clean result
      // also looks like -- so an operator reading silence concluded their
      // conversations were fine (#566).
      note(
        "No session store could be read, so conversations were not checked against the\n" +
          "configured channel accounts. If an account was renamed, chats on the old id\n" +
          "may no longer receive delivery; `openclaw agents pin-delivery` relinks them.",
        "Channel accounts",
      );
    }
  } catch {
    // Detection is best-effort; a command must still run.
  }

  return {
    snapshot,
    baseConfig: snapshot.config ?? {},
  };
}
