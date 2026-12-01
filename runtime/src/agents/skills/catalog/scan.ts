/**
 * Source-root scanning: the ONLY place skill directories are traversed.
 * Runs at index time (boot, sweep, targeted refresh) -- never on the turn path.
 *
 * Scope contract (invariant 4): a source root contains skills as immediate
 * `<name>/SKILL.md` children. Workspace roots are `<workspace>/skills/`, never
 * the whole workspace; a SKILL.md elsewhere is a stray, reported once so an
 * operator can move it, and otherwise invisible.
 */

import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { parseFrontmatter } from "../frontmatter.js";
import type { CatalogEntry, NoteHome, SkillSourceRef, SourceScan } from "./types.js";

function md5(text: string): string {
  return createHash("md5").update(text).digest("hex");
}

/**
 * Safety limits, mirroring the native loader's defaults (workspace.ts): a
 * pathological root must not turn an index scan into unbounded work, and an
 * oversized or symlink-escaping SKILL.md must not enter the catalog.
 */
export const SCAN_MAX_CANDIDATES_PER_ROOT = 300;
export const SCAN_MAX_SKILL_FILE_BYTES = 256_000;
const ROOT_STAMP_RACY_WINDOW_MS = 2_000;

/** Filesystem work counters for skill-catalog scan tests and probes. */
export const skillCatalogScanCounters = {
  rootStats: 0,
  rootReads: 0,
  fileStats: 0,
  fileReads: 0,
};

export function resetSkillCatalogScanCountersForTests(): void {
  skillCatalogScanCounters.rootStats = 0;
  skillCatalogScanCounters.rootReads = 0;
  skillCatalogScanCounters.fileStats = 0;
  skillCatalogScanCounters.fileReads = 0;
}

export type RootDirStamp =
  | { exists: false }
  | { exists: true; dev: number; ino: number; mtimeMs: number; ctimeMs: number; readAt: number };

/** Stat one skill source root without reading its directory entries. */
export async function statSourceRoot(rootDir: string): Promise<RootDirStamp> {
  skillCatalogScanCounters.rootStats += 1;
  try {
    const st = await fsp.stat(rootDir);
    if (!st.isDirectory()) {
      return { exists: false };
    }
    return {
      exists: true,
      dev: st.dev,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      readAt: Date.now(),
    };
  } catch {
    return { exists: false };
  }
}

export function sameRootDirStamp(
  previous: RootDirStamp | null,
  current: RootDirStamp,
  racyWindowMs = ROOT_STAMP_RACY_WINDOW_MS,
): boolean {
  if (!previous) {
    return false;
  }
  if (!previous.exists && !current.exists) {
    return true;
  }
  if (!previous.exists || !current.exists) {
    return false;
  }
  if (previous.readAt - Math.max(current.mtimeMs, current.ctimeMs) < racyWindowMs) {
    return false;
  }
  return (
    previous.dev === current.dev &&
    previous.ino === current.ino &&
    previous.mtimeMs === current.mtimeMs &&
    previous.ctimeMs === current.ctimeMs
  );
}

/** Realpath containment: the resolved file must stay inside the root. */
async function containedRealPath(rootReal: string, candidate: string): Promise<string | null> {
  try {
    const real = await fsp.realpath(candidate);
    return real === rootReal || real.startsWith(rootReal + path.sep) ? real : null;
  } catch {
    return null;
  }
}

/** Frontmatter values are flat strings; tags arrive as "[a, b]" or "a, b". */
export function normalizeTagList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((t) =>
      t
        .trim()
        .replace(/^["']|["']$/g, "")
        .trim(),
    )
    .filter(Boolean);
}

async function statOrNull(p: string): Promise<{ mtimeMs: number; size: number } | null> {
  skillCatalogScanCounters.fileStats += 1;
  try {
    const st = await fsp.stat(p);
    return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch {
    return null;
  }
}

/**
 * Signature over the root's listing: every child name with its SKILL.md and
 * NOTES.md stats. Cheap (readdir + 2N stats), catches add/remove/edit of both
 * bodies and notes, and is the authority the sweep compares against.
 */
export async function computeSourceSignature(rootDir: string): Promise<string> {
  let names: string[];
  skillCatalogScanCounters.rootReads += 1;
  try {
    const dirents = await fsp.readdir(rootDir, { withFileTypes: true });
    names = dirents
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort()
      .slice(0, SCAN_MAX_CANDIDATES_PER_ROOT); // MUST match scanSourceRoot or signatures never converge
  } catch {
    return md5("absent");
  }
  const parts: string[] = [];
  for (const name of names) {
    const skill = await statOrNull(path.join(rootDir, name, "SKILL.md"));
    const notes = await statOrNull(path.join(rootDir, name, "NOTES.md"));
    parts.push(
      `${name}:${skill ? `${skill.mtimeMs}:${skill.size}` : "-"}:${notes ? `${notes.mtimeMs}:${notes.size}` : "-"}`,
    );
  }
  return md5(parts.join("|"));
}

/**
 * Scan one source root into catalog entries + note homes + signature.
 * A child dir with only a NOTES.md still yields a note home (the shared-notes
 * home for a shipped skill is exactly that shape).
 */
export async function scanSourceRoot(rootDir: string, ref: SkillSourceRef): Promise<SourceScan> {
  const entries: CatalogEntry[] = [];
  const noteHomes = new Map<string, NoteHome>();
  let names: string[] = [];
  skillCatalogScanCounters.rootReads += 1;
  try {
    const dirents = await fsp.readdir(rootDir, { withFileTypes: true });
    names = dirents
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort()
      .slice(0, SCAN_MAX_CANDIDATES_PER_ROOT); // MUST match computeSourceSignature
  } catch {
    return { entries, noteHomes, signature: md5("absent") };
  }
  let rootReal: string | null = null;
  try {
    rootReal = await fsp.realpath(rootDir);
  } catch {
    rootReal = null;
  }
  const sigParts: string[] = [];
  for (const name of names) {
    const dir = path.join(rootDir, name);
    const skillFile = path.join(dir, "SKILL.md");
    const skillStat = await statOrNull(skillFile);
    const notesPath = path.join(dir, "NOTES.md");
    const notesStat = await statOrNull(notesPath);
    if (notesStat) {
      noteHomes.set(name, { path: notesPath, mtimeMs: notesStat.mtimeMs, size: notesStat.size });
    }
    // Admission guards decide catalog ENTRY only; the signature parts below
    // always use the raw stat, so computeSourceSignature (guard-free) and this
    // scan can never desynchronize into a rescan loop over a guarded skill.
    let admitted = skillStat;
    if (admitted && admitted.size > SCAN_MAX_SKILL_FILE_BYTES) {
      admitted = null;
    }
    if (admitted && rootReal && !(await containedRealPath(rootReal, skillFile))) {
      admitted = null;
    }
    if (admitted) {
      let content: string;
      skillCatalogScanCounters.fileReads += 1;
      try {
        content = await fsp.readFile(skillFile, "utf8");
      } catch {
        content = "";
      }
      const fm = parseFrontmatter(content);
      entries.push({
        name: fm.name?.trim() || name,
        source: ref,
        skillFile,
        dir,
        description: fm.description?.trim() ?? "",
        emoji: fm.emoji?.trim() || undefined,
        tags: normalizeTagList(fm.tags),
        tier: fm.tier?.trim() || undefined,
        parent: fm.parent?.trim() || undefined,
        frontmatter: fm,
        mtimeMs: admitted.mtimeMs,
        size: admitted.size,
      });
    }
    sigParts.push(
      `${name}:${skillStat ? `${skillStat.mtimeMs}:${skillStat.size}` : "-"}:${notesStat ? `${notesStat.mtimeMs}:${notesStat.size}` : "-"}`,
    );
  }
  return { entries, noteHomes, signature: md5(sigParts.join("|")) };
}

/**
 * Report SKILL.md files under a workspace root OUTSIDE the `skills/` scope so
 * the sweep can log them once. Depth-bounded and index-time only.
 */
export async function findStraySkillFiles(workspaceRoot: string, maxDepth = 2): Promise<string[]> {
  const strays: string[] = [];
  const skillsRoot = path.join(workspaceRoot, "skills");
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let dirents;
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.name.startsWith(".")) continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (full === skillsRoot) continue;
        await walk(full, depth + 1);
      } else if (d.name === "SKILL.md" && dir !== workspaceRoot) {
        strays.push(full);
      }
    }
  }
  await walk(workspaceRoot, 0);
  return strays.sort();
}
