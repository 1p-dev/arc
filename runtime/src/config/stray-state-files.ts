/**
 * Read-only diagnostic: files sitting where the platform's layout says
 * nothing should be.
 *
 * The platform keeps two roots (canon/paths.ts): the state dir and the config
 * home, coinciding only on bare metal. Every time a resolver disagreed with
 * another, a file landed in the wrong tree and stayed: six empty `.db` files
 * at mai's config-home root, a same-named `1p.json` with its `.bak` ring
 * and a `sessions.db` under a k8s tenant's config home beside the live copies
 * in `/data/state`, stray `team-orchestration.db` and `plugin.db` at a state
 * root. None of them is read by anything; all of them mislead the next person
 * who looks. This lists them with the reason, so an operator can act. It
 * never deletes: tenant and host state is not a code path's to remove.
 */

import fs from "node:fs";
import path from "node:path";
import { PLAYER_ONE_CONFIG_FILENAME } from "../canon/config-path.js";
import { isSamePath } from "../canon/paths.js";
import { resolvePlayerOneConfigHome, resolvePlayerOneStateDir } from "../canon/paths.js";

export type StrayStateFileKind =
  /** A zero-byte `.db` at a root: a database opened by a resolver that never wrote to it. */
  | "empty-db-at-root"
  /** A regular `1p.json` (or a member of its backup ring) under a config home that is not the state dir. */
  | "config-copy-at-config-home"
  /** A non-empty `.db` under a config home that is not the state dir: state kept in the wrong tree. */
  | "state-db-at-config-home"
  /** A database name no owner writes any more, at the state root. */
  | "orphan-db-at-state-root";

export type StrayStateFile = {
  kind: StrayStateFileKind;
  path: string;
  bytes: number;
  reason: string;
};

/** Database files no code writes today; their presence at a state root is a footprint. */
export const ORPHAN_STATE_ROOT_DB_NAMES = ["team-orchestration.db", "plugin.db"] as const;

/** A zero-byte database younger than this is one being created, not a stray. */
export const EMPTY_DB_MIN_AGE_MS = 60 * 60 * 1000;

const CONFIG_RING_PREFIXES = [
  `${PLAYER_ONE_CONFIG_FILENAME}.bak`,
  `${PLAYER_ONE_CONFIG_FILENAME}.broken.`,
  `${PLAYER_ONE_CONFIG_FILENAME}.good.`,
] as const;

function isConfigRingMember(name: string): boolean {
  return name === PLAYER_ONE_CONFIG_FILENAME || CONFIG_RING_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Spelling-aware: the two sides come from DIFFERENT resolver routes
 * (`resolvePlayerOneStateDir` honours `PLAYER_ONE_STATE_DIR`, `resolvePlayerOneConfigHome` is
 * HOME-relative). Raw, a bare-metal host whose one tree answers to both names
 * reads as a split layout, and the diagnostic reports the live config, its
 * whole backup ring and every real database as strays "nothing reads".
 */
function samePath(a: string, b: string): boolean {
  return isSamePath(a, b);
}

function listRoot(root: string): fs.Dirent[] {
  try {
    return fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
}

function lstatOrNull(filePath: string): fs.Stats | null {
  try {
    return fs.lstatSync(filePath);
  } catch {
    return null;
  }
}

export function listStrayStateFiles(
  options: {
    stateDir?: string;
    configHome?: string;
    env?: NodeJS.ProcessEnv;
    now?: number;
  } = {},
): StrayStateFile[] {
  const env = options.env ?? process.env;
  const stateDir = path.resolve(options.stateDir ?? resolvePlayerOneStateDir(env));
  const configHome = path.resolve(options.configHome ?? resolvePlayerOneConfigHome(env));
  const now = options.now ?? Date.now();
  const split = !samePath(stateDir, configHome);
  const findings: StrayStateFile[] = [];

  const roots = split ? [stateDir, configHome] : [stateDir];
  for (const root of roots) {
    for (const dirent of listRoot(root)) {
      if (!dirent.isFile()) {
        continue;
      }
      const filePath = path.join(root, dirent.name);
      const stat = lstatOrNull(filePath);
      if (!stat) {
        continue;
      }
      if (dirent.name.endsWith(".db") && stat.size === 0 && now - stat.mtimeMs >= EMPTY_DB_MIN_AGE_MS) {
        findings.push({
          kind: "empty-db-at-root",
          path: filePath,
          bytes: 0,
          reason: "zero-byte database at a root: opened by a resolver that never wrote to it",
        });
      }
    }
  }

  for (const name of ORPHAN_STATE_ROOT_DB_NAMES) {
    const filePath = path.join(stateDir, name);
    const stat = lstatOrNull(filePath);
    if (!stat?.isFile()) {
      continue;
    }
    if (findings.some((f) => f.path === filePath)) {
      continue;
    }
    findings.push({
      kind: "orphan-db-at-state-root",
      path: filePath,
      bytes: stat.size,
      reason: `no code writes ${name}; a footprint of an earlier resolver`,
    });
  }

  if (split) {
    for (const dirent of listRoot(configHome)) {
      if (!dirent.isFile()) {
        continue;
      } // a symlink to the live file is the intended bridge
      const filePath = path.join(configHome, dirent.name);
      const stat = lstatOrNull(filePath);
      if (!stat) {
        continue;
      }
      if (isConfigRingMember(dirent.name)) {
        findings.push({
          kind: "config-copy-at-config-home",
          path: filePath,
          bytes: stat.size,
          reason: `the live config is ${path.join(stateDir, PLAYER_ONE_CONFIG_FILENAME)}; a regular file here is never read`,
        });
      } else if (dirent.name.endsWith(".db") && stat.size > 0) {
        findings.push({
          kind: "state-db-at-config-home",
          path: filePath,
          bytes: stat.size,
          reason: `runtime databases live under the state dir ${stateDir}; nothing reads this copy`,
        });
      }
    }
  }

  findings.sort((a, b) => a.path.localeCompare(b.path));
  return findings;
}

/** One line per finding, or a single all-clear line, for a doctor-style report. */
export function formatStrayStateFilesReport(findings: readonly StrayStateFile[]): string {
  if (findings.length === 0) {
    return "No stray state files: every file at the state dir and config home roots is where the layout puts it.";
  }
  const lines = [
    `${findings.length} stray state file(s) at non-canonical locations (read-only listing; nothing was changed):`,
  ];
  for (const finding of findings) {
    lines.push(`  ${finding.kind}  ${finding.path}  (${finding.bytes} bytes) -- ${finding.reason}`);
  }
  return lines.join("\n");
}
