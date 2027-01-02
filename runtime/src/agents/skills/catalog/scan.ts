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
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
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

/**
 * Most catalog filesystem calls in flight at once, across every source and
 * child of a pass (boot validate, sweep, refresh), so a boot with hundreds of
 * sources never opens more than this many handles (no EMFILE).
 *
 * The calls used to run one after another: about 2,100 awaits at boot on mai
 * (242 sources, 772 entries), each waiting a whole event-loop turn behind the
 * boot's other work, so a 240-of-242-reused warm boot took 32-50 s.
 */
export const SCAN_MAX_FS_IN_FLIGHT = 32;

/**
 * The slot count is per process, not per module graph: the plugin reaches
 * this module through its own graph (see wiring.ts), and two limiters would
 * double the cap.
 */
const fsLimiter = resolveGlobalSingleton(Symbol.for("player-one.agents.skills.catalog.fs-limiter"), () => ({
  inFlight: 0,
  waiters: [] as Array<() => void>,
}));

/** Runs one filesystem call inside the shared slot bound. */
async function withFsSlot<T>(op: () => Promise<T>): Promise<T> {
  if (fsLimiter.inFlight < SCAN_MAX_FS_IN_FLIGHT) {
    fsLimiter.inFlight += 1;
  } else {
    // The releasing call hands its slot straight to us; inFlight is unchanged.
    await new Promise<void>((resolve) => fsLimiter.waiters.push(resolve));
  }
  try {
    return await op();
  } finally {
    const next = fsLimiter.waiters.shift();
    if (next) {
      next();
    } else {
      fsLimiter.inFlight -= 1;
    }
  }
}

/**
 * A source root that exists but cannot be read right now (EACCES, EMFILE,
 * EIO, a failed realpath...). Never cached as absent: the catalog keeps the
 * source as it was, marks it dirty, and the sweep tries again. The message
 * names the step and errno only, never the path (it can hold a home dir).
 */
export class SourceUnreadableError extends Error {
  readonly step: "readdir" | "realpath";
  readonly code: string | undefined;
  constructor(step: "readdir" | "realpath", code: string | undefined) {
    super(`${step} failed${code ? ` (${code})` : ""}`);
    this.name = "SourceUnreadableError";
    this.step = step;
    this.code = code;
  }
}

/** By name, not instanceof: the plugin's module graph has its own copy of this class. */
export function isSourceUnreadableError(err: unknown): err is SourceUnreadableError {
  return err instanceof Error && err.name === "SourceUnreadableError";
}

function errnoCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** Only these mean the root is really not there; any other readdir failure is "unreadable". */
const ABSENT_ROOT_CODES = new Set(["ENOENT", "ENOTDIR"]);
const isAbsentCode = (code: string | undefined): boolean => code !== undefined && ABSENT_ROOT_CODES.has(code);

/**
 * The root's candidate child names, sorted and capped; null when the root does
 * not exist. Scan and signature both list through this, so they cannot drift.
 */
async function listCandidateNames(rootDir: string): Promise<string[] | null> {
  let dirents;
  try {
    dirents = await withFsSlot(() => fsp.readdir(rootDir, { withFileTypes: true }));
  } catch (err) {
    const code = errnoCode(err);
    if (code && ABSENT_ROOT_CODES.has(code)) {
      return null;
    }
    throw new SourceUnreadableError("readdir", code);
  }
  return dirents
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .toSorted()
    .slice(0, SCAN_MAX_CANDIDATES_PER_ROOT);
}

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
    const st = await withFsSlot(() => fsp.stat(rootDir));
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
  if (previous.readAt - current.mtimeMs < racyWindowMs) {
    return false;
  }
  return (
    previous.dev === current.dev &&
    previous.ino === current.ino &&
    previous.mtimeMs === current.mtimeMs &&
    previous.ctimeMs === current.ctimeMs
  );
}

type ContainedRealPath = { real: string } | "absent" | "outside" | "err";

/** Realpath containment: the resolved file must stay inside the root. */
async function containedRealPath(rootReal: string, candidate: string): Promise<ContainedRealPath> {
  try {
    const real = await withFsSlot(() => fsp.realpath(candidate));
    return real === rootReal || real.startsWith(rootReal + path.sep) ? { real } : "outside";
  } catch (err) {
    const code = errnoCode(err);
    if (isAbsentCode(code)) {
      return "absent";
    }
    return code === "ELOOP" ? "outside" : "err";
  }
}

/** Frontmatter values are flat strings; tags arrive as "[a, b]" or "a, b". */
export function normalizeTagList(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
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

async function statOrNull(p: string, flagUnreadable = false): Promise<FileStamp | "err" | null> {
  skillCatalogScanCounters.fileStats += 1;
  try {
    const st = await withFsSlot(() => fsp.stat(p));
    return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch (err) {
    const code = errnoCode(err);
    return flagUnreadable && !isAbsentCode(code) && code !== "ELOOP" ? "err" : null;
  }
}

type FileStamp = { mtimeMs: number; size: number };
type SigField = FileStamp | "err" | null;

/** One child's part of a source signature; scan and signature share it so they cannot drift. */
function signaturePart(name: string, skill: SigField, notes: SigField): string {
  const fmt = (s: SigField) => (s === "err" ? "err" : s ? `${s.mtimeMs}:${s.size}` : "-");
  return `${name}:${fmt(skill)}:${fmt(notes)}`;
}

/**
 * Signature over the root's listing: every child name with its SKILL.md and
 * NOTES.md stats. Cheap (readdir + 2N stats), catches add/remove/edit of both
 * bodies and notes, and is the authority the sweep compares against.
 */
export async function computeSourceSignature(rootDir: string): Promise<string> {
  skillCatalogScanCounters.rootReads += 1;
  const names = await listCandidateNames(rootDir);
  if (!names) {
    return md5("absent");
  }
  // Children stat concurrently (bounded by withFsSlot); parts keep the sorted
  // name order, so the signature is the same string the sequential walk made.
  const parts = await Promise.all(
    names.map(async (name) => {
      const [skill, notes] = await Promise.all([
        statOrNull(path.join(rootDir, name, "SKILL.md")),
        statOrNull(path.join(rootDir, name, "NOTES.md")),
      ]);
      return signaturePart(name, skill, notes);
    }),
  );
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
  let incomplete = false;
  skillCatalogScanCounters.rootReads += 1;
  const names = await listCandidateNames(rootDir);
  if (!names) {
    return { entries, noteHomes, signature: md5("absent") };
  }
  // Containment fails closed: without the root's real path no child can be
  // checked, so nothing from this root is admitted on this pass.
  let rootReal: string;
  try {
    rootReal = await withFsSlot(() => fsp.realpath(rootDir));
  } catch (err) {
    throw new SourceUnreadableError("realpath", errnoCode(err));
  }
  // Each child is read concurrently (bounded by withFsSlot), but within one
  // child the steps stay in order: its SKILL.md is read only after its own
  // size and realpath containment checks pass. Results are then folded in the
  // sorted name order, so entries, note homes and the signature come out as
  // the sequential walk made them.
  const children = await Promise.all(
    names.map(async (name) => {
      const dir = path.join(rootDir, name);
      const skillFile = path.join(dir, "SKILL.md");
      const notesPath = path.join(dir, "NOTES.md");
      const [skillRes, notesRes] = await Promise.all([statOrNull(skillFile, true), statOrNull(notesPath, true)]);
      const skillStat = skillRes === "err" ? null : skillRes;
      const notesStat = notesRes === "err" ? null : notesRes;
      // Admission guards decide catalog ENTRY only; the signature part always
      // uses the raw stat, so computeSourceSignature (guard-free) and this
      // scan can never desynchronize into a rescan loop over a guarded skill.
      let admitted = skillStat;
      if (admitted && admitted.size > SCAN_MAX_SKILL_FILE_BYTES) {
        admitted = null;
      }
      // The body is read through the real path the containment check
      // resolved, never through the link again.
      const realRes = admitted ? await containedRealPath(rootReal, skillFile) : null;
      const realSkillFile = realRes && typeof realRes === "object" ? realRes.real : null;
      let entry: CatalogEntry | null = null;
      if (admitted && realSkillFile) {
        let content: string;
        skillCatalogScanCounters.fileReads += 1;
        try {
          content = await withFsSlot(() => fsp.readFile(realSkillFile, "utf8"));
        } catch (err) {
          const code = errnoCode(err);
          const skillSig: SigField = isAbsentCode(code) ? null : code === "ELOOP" ? skillRes : "err";
          incomplete ||= skillSig === "err" || notesRes === "err";
          return { name, notesPath, notesStat, entry: null, sigPart: signaturePart(name, skillSig, notesRes) };
        }
        const fm = parseFrontmatter(content);
        entry = {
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
        };
      }
      const skillSig: SigField = realRes === "err" ? "err" : realRes === "absent" ? null : skillRes;
      incomplete ||= skillSig === "err" || notesRes === "err";
      return { name, notesPath, notesStat, entry, sigPart: signaturePart(name, skillSig, notesRes) };
    }),
  );
  const sigParts: string[] = [];
  for (const child of children) {
    if (child.notesStat) {
      noteHomes.set(child.name, {
        path: child.notesPath,
        mtimeMs: child.notesStat.mtimeMs,
        size: child.notesStat.size,
      });
    }
    if (child.entry) {
      entries.push(child.entry);
    }
    sigParts.push(child.sigPart);
  }
  return { entries, noteHomes, signature: md5(sigParts.join("|")), ...(incomplete ? { incomplete: true } : {}) };
}

/**
 * Report SKILL.md files under a workspace root OUTSIDE the `skills/` scope so
 * the sweep can log them once. Depth-bounded and index-time only.
 */
export async function findStraySkillFiles(workspaceRoot: string, maxDepth = 2): Promise<string[]> {
  const strays: string[] = [];
  const skillsRoot = path.join(workspaceRoot, "skills");
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) {
      return;
    }
    let dirents;
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.name.startsWith(".")) {
        continue;
      }
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (full === skillsRoot) {
          continue;
        }
        await walk(full, depth + 1);
      } else if (d.name === "SKILL.md" && dir !== workspaceRoot) {
        strays.push(full);
      }
    }
  }
  await walk(workspaceRoot, 0);
  return strays.toSorted();
}
