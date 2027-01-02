import fsPromises from "node:fs/promises";
import path from "node:path";
import type { SandboxListPrune } from "./fs-bridge.js";

type NormalizedListPrune = {
  skipDirs: ReadonlySet<string>;
  keepOnlyIn: ReadonlyMap<string, string | null>;
  keepOnlyAt: ReadonlyArray<{ segments: readonly string[]; keepChild: string | null }>;
};

function normalizePrunePath(raw: string): string {
  return raw
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/")
    .toLowerCase();
}

function normalizeListPrune(prune: SandboxListPrune | undefined): NormalizedListPrune | null {
  if (!prune) {
    return null;
  }
  const skipDirs = new Set<string>();
  for (const dir of prune.skipDirs ?? []) {
    skipDirs.add(normalizePrunePath(dir));
  }
  const keepOnlyIn = new Map<string, string | null>();
  for (const rule of prune.keepOnlyChildIn ?? []) {
    const dir = normalizePrunePath(rule.dir);
    const keepChild = rule.keepChild ? rule.keepChild.toLowerCase() : null;
    if (keepOnlyIn.has(dir)) {
      if (keepOnlyIn.get(dir) !== keepChild) {
        keepOnlyIn.set(dir, null);
      }
    } else {
      keepOnlyIn.set(dir, keepChild);
    }
  }
  const keepOnlyAt: Array<{ segments: readonly string[]; keepChild: string | null }> = [];
  for (const rule of prune.keepOnlyChildAt ?? []) {
    const segments = rule.segments.filter(Boolean).map((segment) => segment.toLowerCase());
    if (segments.length > 0) {
      keepOnlyAt.push({
        segments,
        keepChild: rule.keepChild ? rule.keepChild.toLowerCase() : null,
      });
    }
  }
  return { skipDirs, keepOnlyIn, keepOnlyAt };
}

function allowedChildForDir(
  relDirLower: string,
  prune: NormalizedListPrune | null,
): { restricted: boolean; allowedChild: string | null } {
  if (!prune) {
    return { restricted: false, allowedChild: null };
  }
  let restricted = false;
  let allowedChild: string | null = null;
  if (prune.keepOnlyIn.has(relDirLower)) {
    restricted = true;
    allowedChild = prune.keepOnlyIn.get(relDirLower) ?? null;
  }
  const relSegments = relDirLower ? relDirLower.split("/") : [];
  for (const rule of prune.keepOnlyAt) {
    if (
      relSegments.length >= rule.segments.length &&
      rule.segments.every(
        (segment, index) => relSegments[relSegments.length - rule.segments.length + index] === segment,
      )
    ) {
      if (!restricted) {
        restricted = true;
        allowedChild = rule.keepChild;
      } else if (allowedChild !== rule.keepChild) {
        allowedChild = null;
      }
    }
  }
  return { restricted, allowedChild };
}

/**
 * Bounded, symlink-skipping recursive file listing over a host mirror directory.
 *
 * Shared by every hostPath-backed sandbox fs-bridge (Docker mirror, host test
 * bridges). Uses lstat semantics (`readdir` withFileTypes): symlinks are never
 * followed and never returned, so the walk cannot escape `rootHostPath` even if a
 * subdirectory is a symlink out. Skips `.git`/`node_modules` and any pruned
 * subtrees before descending so excluded trees do not count against `max`.
 * Returns posix paths relative to `rootHostPath`, capped at `max`. Each returned
 * path is still meant to be read via the bridge's readFile, which re-validates
 * the sandbox boundary.
 */
export async function listRegularFilesUnderHostPath(
  rootHostPath: string,
  max: number,
  prune?: SandboxListPrune,
): Promise<string[]> {
  const out: string[] = [];
  const limit = Math.max(0, Math.floor(max));
  const rules = normalizeListPrune(prune);
  if (limit === 0 || rules?.skipDirs.has("")) {
    return out;
  }
  const walk = async (absDir: string, relDir: string): Promise<void> => {
    if (out.length >= limit) {
      return;
    }
    const relDirLower = relDir.toLowerCase();
    if (rules?.skipDirs.has(relDirLower)) {
      return;
    }
    let entries;
    try {
      entries = await fsPromises.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    const { restricted, allowedChild } = allowedChildForDir(relDirLower, rules);
    for (const entry of entries) {
      if (out.length >= limit) {
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      const nameLower = entry.name.toLowerCase();
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (restricted && (allowedChild === null || nameLower !== allowedChild)) {
          continue;
        }
        const childLower = relDirLower ? `${relDirLower}/${nameLower}` : nameLower;
        if (rules?.skipDirs.has(childLower)) {
          continue;
        }
        await walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile()) {
        if (restricted) {
          continue;
        }
        out.push(rel);
      }
    }
  };
  await walk(rootHostPath, "");
  return out;
}
