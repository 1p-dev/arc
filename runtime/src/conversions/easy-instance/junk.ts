/**
 * The old backups and junk an Easy export carries, removed once during the
 * conversion. The customer keeps their own export, and infra takes a fresh
 * platform backup after the first boot (operator decision, 2026-10-16).
 *
 * AN ALLOWLIST, NOT A GLOB. Each pattern names its root, the exact parent
 * directories (a `*` is one real directory, never a symlink, never `**`), the
 * entry name and whether it is a file or a directory. Anything a pattern does
 * not name stays. The list was drawn from a real customer export (Easy 0.3.286,
 * 2026-10-16, 5.7 GB of embedded backup parts alone) and the rename's host
 * rules (scripts/rename-player-one/host/RULES.md K1 to K3).
 *
 * A SECOND FENCE. Whatever a pattern matches, `protectedReason` refuses the
 * live databases and their WAL and shared-memory files, the vault key ring and
 * installation marker, the boot markers, the config, and anything inside the
 * agents' transcripts (including the `*.jsonl.{deleted,reset}.*` archives,
 * which are live format), the sealed flow builds, the flow app data, the
 * quarantined attachments or the workspaces. A candidate that is one of them,
 * holds one, or sits inside a protected tree is reported and left.
 *
 * Runs only inside the conversion window (marker absent or in-progress), never
 * on a converted instance: `jobs/backups/exports` is where Player One's own
 * backups live once it runs.
 */

import fs from "node:fs";
import path from "node:path";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { LEGACY_CONFIG_FILENAMES } from "../../canon/legacy-names.js";
import { isWithin } from "../../canon/paths.js";
import { LEGACY_DB_FILENAME, PLAYER_ONE_DB_FILENAME } from "../../player-one-db/database.js";
import { resolveOrchestrationDbPath } from "../../player-one-db/orchestration-store-path.js";
import {
  apparentBytes,
  type ConversionContext,
  type ConversionRoots,
  displayPath,
  EASY_CONVERSION_MARKER_FILENAME,
  formatBytes,
  lstatOrNull,
  readDirEntries,
} from "./context.js";

export type JunkPattern = {
  id: string;
  root: "state" | "home";
  /** Directory names below the root; `*` is any one real directory. */
  parent: readonly string[];
  name: RegExp;
  kind: "file" | "dir";
};

const OLD_CONFIG = "(?:openclaw|easy)";

export const EASY_JUNK_PATTERNS: readonly JunkPattern[] = [
  // A: backup export parts the old instance kept (age-encrypted zips, manifest, info).
  { id: "embedded-backup-exports", root: "state", parent: ["jobs", "backups", "exports"], name: /^.+$/u, kind: "dir" },
  { id: "embedded-backup-exports", root: "state", parent: ["jobs", "backups", "exports"], name: /^.+$/u, kind: "file" },
  // B: copies taken by hand before repairs (easy-before-*.db, orchestration-before-*.db).
  { id: "manual-repair-backups", root: "state", parent: [], name: /^manual-repair-backups$/u, kind: "dir" },
  // C: `<name>.db.bak*` database copies beside the live ones.
  { id: "db-bak-copies", root: "state", parent: [], name: /^.+\.db\.bak.*$/u, kind: "file" },
  { id: "db-bak-copies", root: "state", parent: ["jobs"], name: /^.+\.db\.bak.*$/u, kind: "file" },
  { id: "db-bak-copies", root: "home", parent: ["jobs"], name: /^.+\.db\.bak.*$/u, kind: "file" },
  { id: "easy-before-db", root: "state", parent: [], name: /^easy-before-.+\.db$/u, kind: "file" },
  // D: purge and lead backups an agent wrote under state/backups/.
  { id: "state-backups", root: "state", parent: [], name: /^backups$/u, kind: "dir" },
  // E: the old config's rings and copies (the config itself is renamed, never matched).
  {
    id: "old-config-ring",
    root: "state",
    parent: [],
    name: new RegExp(`^${OLD_CONFIG}\\.json\\.(?:bak.*|good\\..+|broken\\..+)$`, "u"),
    kind: "file",
  },
  {
    id: "old-config-ring",
    root: "home",
    parent: [],
    name: new RegExp(`^${OLD_CONFIG}\\.json\\.(?:bak.*|good\\..+|broken\\..+)$`, "u"),
    kind: "file",
  },
  {
    id: "old-config-backups",
    root: "state",
    parent: ["config-backups"],
    name: new RegExp(`^${OLD_CONFIG}\\..+$`, "u"),
    kind: "file",
  },
  {
    id: "old-config-backups",
    root: "home",
    parent: ["config-backups"],
    name: new RegExp(`^${OLD_CONFIG}\\..+$`, "u"),
    kind: "file",
  },
  { id: "merge-backups", root: "state", parent: [], name: /^\.merge-backup-v[12]$/u, kind: "dir" },
  { id: "merge-backups", root: "home", parent: [], name: /^\.merge-backup-v[12]$/u, kind: "dir" },
  {
    id: "old-agents-backup",
    root: "state",
    parent: [],
    name: new RegExp(`^${OLD_CONFIG}-agents-backup\\.json.*$`, "u"),
    kind: "file",
  },
  // F: dated copies of the Google Workspace CLI credentials.
  { id: "gws-config-copies", root: "home", parent: [], name: /^gws-config.*\.bak-.+$/u, kind: "dir" },
  // G: pre-update file copies.
  { id: "update-backups", root: "state", parent: [], name: /^update-backups$/u, kind: "dir" },
  { id: "update-backups", root: "home", parent: [], name: /^update-backups$/u, kind: "dir" },
  // H: Claude Code's own config backups, custom-skill edit backups. NOT the
  // `backups/` and `*.bak.*` files inside `flowdown-builds/flow_build_*`: those
  // directories are sealed accepted artifacts whose integrity hash covers every
  // file in them (flowdown/builds/artifacts.ts, computeFlowBuildArtifactHash),
  // so removing one makes the flow refuse to run until it is recompiled.
  { id: "claude-backups", root: "state", parent: ["claude"], name: /^backups$/u, kind: "dir" },
  { id: "custom-skill-backups", root: "home", parent: ["custom-skills", "*"], name: /^\.backups$/u, kind: "dir" },
];

const SQLITE_SIDECAR = /-(?:wal|shm|journal)$/u;
const TRANSCRIPT_ARCHIVE = /\.jsonl\.(?:deleted|reset)\./u;

/** Trees nothing inside of may be removed. */
function protectedTrees(roots: ConversionRoots): string[] {
  const { stateDir, configHome } = roots;
  return [
    path.join(stateDir, "agents"),
    path.join(stateDir, "flowdown-builds"),
    path.join(stateDir, "flowdown-app-data"),
    path.join(stateDir, "quarantined-attachments"),
    path.join(configHome, "workspaces"),
    path.join(configHome, "vault-keys"),
  ];
}

/** Paths no pattern may remove, nor any directory holding them. */
function protectedPaths(roots: ConversionRoots): string[] {
  const { stateDir } = roots;
  const orchestrationDb = resolveOrchestrationDbPath({ stateDir });
  const databases = [
    path.join(stateDir, PLAYER_ONE_DB_FILENAME),
    path.join(stateDir, LEGACY_DB_FILENAME),
    orchestrationDb,
  ];
  // Every live database at the state root and in jobs/, whatever its name.
  for (const dir of [stateDir, path.dirname(orchestrationDb)]) {
    for (const entry of readDirEntries(dir)) {
      if (entry.isFile() && entry.name.endsWith(".db") && !entry.name.startsWith("easy-before-")) {
        databases.push(path.join(dir, entry.name));
      }
    }
  }
  return [
    ...databases.flatMap((db) => [db, `${db}-wal`, `${db}-shm`, `${db}-journal`]),
    path.join(stateDir, "vault-installation.json"),
    path.join(stateDir, ".setup-done"),
    path.join(stateDir, ".state-merge-v2.done"),
    path.join(stateDir, ".historical-path-recovery-v2.done"),
    path.join(stateDir, ".orchestration-db-migrate-v2.done"),
    path.join(stateDir, EASY_CONVERSION_MARKER_FILENAME),
    path.join(stateDir, PLAYER_ONE_CONFIG_FILENAME),
    ...LEGACY_CONFIG_FILENAMES.map((name) => path.join(stateDir, name)),
    ...protectedTrees(roots),
  ];
}

/** Why `candidate` must stay, or null when the allowlist may take it. */
export function protectedReason(
  roots: ConversionRoots,
  candidate: string,
  kept: readonly string[] = protectedPaths(roots),
): string | null {
  const name = path.basename(candidate);
  if (SQLITE_SIDECAR.test(name)) {
    return "a SQLite sidecar";
  }
  if (TRANSCRIPT_ARCHIVE.test(name)) {
    return "a transcript archive";
  }
  for (const keptPath of kept) {
    if (isWithin(candidate, keptPath, { realpath: false })) {
      return `holds ${displayPath(roots, keptPath)}`;
    }
  }
  for (const tree of protectedTrees(roots)) {
    if (isWithin(tree, candidate, { realpath: false })) {
      return `inside ${displayPath(roots, tree)}`;
    }
  }
  return null;
}

export type JunkCandidate = { pattern: string; path: string; kind: "file" | "dir"; bytes: number };

function expandParents(base: string, segments: readonly string[]): string[] {
  let dirs = [base];
  for (const segment of segments) {
    const next: string[] = [];
    for (const dir of dirs) {
      if (segment === "*") {
        for (const entry of readDirEntries(dir)) {
          if (entry.isDirectory()) {
            next.push(path.join(dir, entry.name));
          }
        }
      } else if (lstatOrNull(path.join(dir, segment))?.isDirectory()) {
        next.push(path.join(dir, segment));
      }
    }
    dirs = next;
  }
  return dirs;
}

/** Every candidate the allowlist matches, with what the fence refused. */
export function planJunk(roots: ConversionRoots): { candidates: JunkCandidate[]; refused: string[] } {
  const candidates: JunkCandidate[] = [];
  const refused: string[] = [];
  const seen = new Set<string>();
  const kept = protectedPaths(roots);
  for (const pattern of EASY_JUNK_PATTERNS) {
    const base = pattern.root === "state" ? roots.stateDir : roots.configHome;
    for (const parent of expandParents(base, pattern.parent)) {
      for (const entry of readDirEntries(parent)) {
        if (!pattern.name.test(entry.name)) {
          continue;
        }
        const isKind = pattern.kind === "dir" ? entry.isDirectory() : entry.isFile();
        if (!isKind) {
          continue;
        }
        const target = path.join(parent, entry.name);
        if (seen.has(target)) {
          continue;
        }
        seen.add(target);
        const why = protectedReason(roots, target, kept);
        if (why) {
          refused.push(`${displayPath(roots, target)} (${why})`);
          continue;
        }
        candidates.push({ pattern: pattern.id, path: target, kind: pattern.kind, bytes: apparentBytes(target) });
      }
    }
  }
  return { candidates, refused };
}

/** Remove the allowlisted junk, or list it in a dry run. A file that will not go is reported, not fatal. */
export function removeJunk(ctx: ConversionContext): void {
  const { candidates, refused } = planJunk(ctx.roots);
  for (const line of refused) {
    ctx.log.warn(`junk: matched but kept, ${line}`);
  }
  const report = ctx.report.junk;
  for (const candidate of candidates) {
    if (ctx.dryRun) {
      ctx.log.info(
        `junk: would remove ${displayPath(ctx.roots, candidate.path)}${candidate.kind === "dir" ? "/" : ""} (${candidate.pattern}, ${formatBytes(candidate.bytes)})`,
      );
    } else {
      try {
        fs.rmSync(candidate.path, { recursive: candidate.kind === "dir", force: false });
      } catch (error) {
        report.failed.push(
          `${displayPath(ctx.roots, candidate.path)}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`,
        );
        continue;
      }
    }
    if (candidate.kind === "dir") {
      report.removedDirs += 1;
    } else {
      report.removedFiles += 1;
    }
    report.bytes += candidate.bytes;
    report.byPattern[candidate.pattern] = (report.byPattern[candidate.pattern] ?? 0) + candidate.bytes;
  }
  const verb = ctx.dryRun ? "would remove" : "removed";
  ctx.log.info(
    `junk: ${verb} ${report.removedFiles} file(s) and ${report.removedDirs} directory(ies), ${formatBytes(report.bytes)}` +
      Object.entries(report.byPattern)
        .map(([id, bytes]) => `; ${id} ${formatBytes(bytes)}`)
        .join(""),
  );
  for (const failure of report.failed) {
    ctx.log.warn(`junk: could not remove ${failure}`);
  }
}
