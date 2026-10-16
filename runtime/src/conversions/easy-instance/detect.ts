/**
 * The gate: is the tree this container booted on an old Easy instance that
 * has not been converted yet?
 *
 * Read-only. A marker in the state dir is the first answer: "complete" means
 * only the per-boot link is due, "in-progress" means a run stopped part way
 * and resumes. Without a marker, the tree is Easy-shaped when any of these
 * holds, and never otherwise:
 *
 *   - old-config: a real `openclaw.json` or `easy.json` in the state dir and
 *     no `1p.json` beside it;
 *   - old-database: a non-empty `easy.db` and no non-empty `1p.db`;
 *   - old-workspace-state: a workspace with a real `.openclaw/` directory and
 *     no `1p.json` (a Player One install that has a config is never
 *     converted for a workspace alone: the junk step would take its own
 *     backups).
 *
 * A fresh volume has none of these. Bare metal (mai, host.example.com) never gets here:
 * its state dir IS its config home, which this refuses outright, and the host
 * step already left `1p.json`, `1p.db` and only symlinks under the old names.
 */

import fs from "node:fs";
import path from "node:path";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { LEGACY_CONFIG_FILENAMES } from "../../canon/legacy-names.js";
import { isSamePath, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { LEGACY_DB_FILENAME, PLAYER_ONE_DB_FILENAME } from "../../player-one-db/database.js";
import {
  type ConversionReport,
  type ConversionRoots,
  EASY_CONFIG_HOME_DIRNAME,
  EASY_CONVERSION_MARKER_FILENAME,
  isRealDir,
  isRealFile,
  lstatOrNull,
  readDirEntries,
} from "./context.js";

export type ConversionMarker = {
  version: number;
  conversion: "easy-instance";
  status: "in-progress" | "complete";
  startedAt: string;
  completedAt?: string;
  build?: string;
  signals?: string[];
  report?: ConversionReport;
};

export type Detection =
  | { state: "bare-metal" }
  /** `marker` is null when the file exists but cannot be read: treated as done, never as a reason to delete. */
  | { state: "converted"; marker: ConversionMarker | null }
  | { state: "resume"; marker: ConversionMarker }
  | { state: "easy"; signals: string[] }
  | { state: "none"; notes: string[] };

export function markerPath(roots: ConversionRoots): string {
  return path.join(roots.stateDir, EASY_CONVERSION_MARKER_FILENAME);
}

function readMarker(file: string): ConversionMarker | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ConversionMarker>;
    if (parsed?.conversion === "easy-instance" && (parsed.status === "in-progress" || parsed.status === "complete")) {
      return parsed as ConversionMarker;
    }
  } catch {
    // Unreadable: the caller treats it as complete.
  }
  return null;
}

function nonEmptyFile(target: string): boolean {
  const stat = lstatOrNull(target);
  return stat !== null && stat.isFile() && stat.size > 0;
}

/** The real old config files in the state dir (symlinks are not configs). */
export function realOldConfigFiles(roots: ConversionRoots): string[] {
  return LEGACY_CONFIG_FILENAMES.map((name) => path.join(roots.stateDir, name)).filter(isRealFile);
}

/**
 * The conventional workspace roots: `<configHome>/workspaces/*` and the state
 * dir's `workspace` and `workspace-*` directories. Real directories only.
 */
export function conventionalWorkspaceRoots(roots: ConversionRoots, env: NodeJS.ProcessEnv): string[] {
  const found: string[] = [];
  const workspacesDir = resolvePlayerOneWorkspacesDir(env);
  for (const entry of readDirEntries(workspacesDir)) {
    if (entry.isDirectory()) {
      found.push(path.join(workspacesDir, entry.name));
    }
  }
  for (const entry of readDirEntries(roots.stateDir)) {
    if (entry.isDirectory() && (entry.name === "workspace" || entry.name.startsWith("workspace-"))) {
      found.push(path.join(roots.stateDir, entry.name));
    }
  }
  return found;
}

export function hasOldWorkspaceStateDir(workspaceRoot: string): boolean {
  return isRealDir(path.join(workspaceRoot, EASY_CONFIG_HOME_DIRNAME));
}

export function detectEasyInstance(roots: ConversionRoots, env: NodeJS.ProcessEnv): Detection {
  if (isSamePath(roots.stateDir, roots.configHome)) {
    return { state: "bare-metal" };
  }
  const marker = markerPath(roots);
  if (lstatOrNull(marker)) {
    const parsed = readMarker(marker);
    if (parsed?.status === "in-progress") {
      return { state: "resume", marker: parsed };
    }
    return { state: "converted", marker: parsed };
  }

  const liveConfigExists = lstatOrNull(path.join(roots.stateDir, PLAYER_ONE_CONFIG_FILENAME)) !== null;
  const oldConfigs = realOldConfigFiles(roots);
  const signals: string[] = [];
  const notes: string[] = [];
  if (oldConfigs.length > 0) {
    if (liveConfigExists) {
      notes.push(
        `${oldConfigs.map((file) => path.basename(file)).join(", ")} sits beside ${PLAYER_ONE_CONFIG_FILENAME} and is not read`,
      );
    } else {
      signals.push("old-config");
    }
  }
  if (
    nonEmptyFile(path.join(roots.stateDir, LEGACY_DB_FILENAME)) &&
    !nonEmptyFile(path.join(roots.stateDir, PLAYER_ONE_DB_FILENAME))
  ) {
    signals.push("old-database");
  }
  if (!liveConfigExists && conventionalWorkspaceRoots(roots, env).some(hasOldWorkspaceStateDir)) {
    signals.push("old-workspace-state");
  }
  return signals.length > 0 ? { state: "easy", signals } : { state: "none", notes };
}
