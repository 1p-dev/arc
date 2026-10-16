/**
 * Shared shapes and filesystem helpers for the one-time Easy instance
 * conversion. Nothing here decides anything; see `index.ts` for the order and
 * `../README.md` for why this directory exists and how it is removed.
 */

import fs from "node:fs";
import path from "node:path";
import { LEGACY_CONFIG_HOME_DIRNAMES } from "../../canon/legacy-names.js";
import { relativeWithin, resolvePlayerOneConfigHome, resolvePlayerOneStateDir } from "../../canon/paths.js";

/** Bumped when a step is added or changes meaning; recorded in the marker. */
export const EASY_CONVERSION_VERSION = 1;

/** The marker in the state dir: written "in-progress" before the first change, "complete" after the last. */
export const EASY_CONVERSION_MARKER_FILENAME = ".converted-from-easy.json";

/** Set to `1` to print the plan and change nothing. At boot it also stops the boot (see index.ts). */
export const EASY_CONVERSION_DRY_RUN_ENV = "PLAYER_ONE_EASY_CONVERSION_DRY_RUN";

/**
 * The config home an Easy instance wrote its stored paths under. Easy exports
 * carry it as `openclaw-home/`, and every stored absolute path names
 * `/home/node/.openclaw/...`. It is one of the canon's legacy config homes.
 */
export const EASY_CONFIG_HOME_DIRNAME = ".openclaw";
if (!LEGACY_CONFIG_HOME_DIRNAMES.includes(EASY_CONFIG_HOME_DIRNAME)) {
  throw new Error(`${EASY_CONFIG_HOME_DIRNAME} is not a legacy config home in canon/legacy-names.ts`);
}

export type ConversionLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

export type ConversionRoots = {
  /** `PLAYER_ONE_STATE_DIR` (`/data/state` on a tenant). */
  stateDir: string;
  /** `~/.1p` (`/home/node/.1p` on a tenant, the PVC's `home/` subPath). */
  configHome: string;
  /** `~/.openclaw`, beside the config home, on the container overlay. */
  oldConfigHome: string;
};

export function resolveConversionRoots(env: NodeJS.ProcessEnv): ConversionRoots {
  const configHome = resolvePlayerOneConfigHome(env);
  return {
    stateDir: resolvePlayerOneStateDir(env),
    configHome,
    oldConfigHome: path.join(path.dirname(configHome), EASY_CONFIG_HOME_DIRNAME),
  };
}

/**
 * What a run did, or would do in a dry run. Counts and names only: no file
 * contents, no config values, nothing from a chat.
 */
export type ConversionReport = {
  databases: {
    checkpointed: string[];
    adopted: boolean;
    strayRemoved: string[];
    homeCopiesRemoved: string[];
  };
  foldPaths: { memorySystems: number; workspaces: number };
  workspaces: { renamed: string[]; alreadyDone: number; conflicts: string[]; skipped: string[] };
  caches: { removed: string[] };
  junk: {
    removedFiles: number;
    removedDirs: number;
    bytes: number;
    byPattern: Record<string, number>;
    failed: string[];
  };
  homeConfigLinksRemoved: string[];
  permissionsTightened: number;
  oldConfigHomeLink: string;
  config: { renamedFrom: string | null; placeholders: string[]; includes: number };
};

export function emptyReport(): ConversionReport {
  return {
    databases: { checkpointed: [], adopted: false, strayRemoved: [], homeCopiesRemoved: [] },
    foldPaths: { memorySystems: 0, workspaces: 0 },
    workspaces: { renamed: [], alreadyDone: 0, conflicts: [], skipped: [] },
    caches: { removed: [] },
    junk: { removedFiles: 0, removedDirs: 0, bytes: 0, byPattern: {}, failed: [] },
    homeConfigLinksRemoved: [],
    permissionsTightened: 0,
    oldConfigHomeLink: "untouched",
    config: { renamedFrom: null, placeholders: [], includes: 0 },
  };
}

export type ConversionContext = {
  roots: ConversionRoots;
  env: NodeJS.ProcessEnv;
  dryRun: boolean;
  log: ConversionLogger;
  report: ConversionReport;
};

/** Thrown when the conversion must stop the boot rather than continue on a half-converted tree. */
export class EasyConversionRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EasyConversionRefusal";
  }
}

export function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
}

/** A regular file, not a symlink to one. */
export function isRealFile(target: string): boolean {
  return lstatOrNull(target)?.isFile() === true;
}

/** A directory, not a symlink to one. */
export function isRealDir(target: string): boolean {
  return lstatOrNull(target)?.isDirectory() === true;
}

/** Directory entries, or none when the directory is absent or unreadable. */
export function readDirEntries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Apparent bytes under `target`, never following a symlink. */
export function apparentBytes(target: string): number {
  const stat = lstatOrNull(target);
  if (!stat) {
    return 0;
  }
  if (!stat.isDirectory()) {
    return stat.isFile() ? stat.size : 0;
  }
  let total = 0;
  for (const entry of readDirEntries(target)) {
    total += apparentBytes(path.join(target, entry.name));
  }
  return total;
}

/** `path` relative to the root it sits under, for log lines. */
export function displayPath(roots: ConversionRoots, target: string): string {
  for (const [label, root] of [
    ["state", roots.stateDir],
    ["home", roots.configHome],
  ] as const) {
    const relative = relativeWithin(root, target, { realpath: false });
    if (relative !== null) {
      return `${label}/${relative}`;
    }
  }
  return target;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  }
  if (bytes >= 1024 ** 2) {
    return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}
