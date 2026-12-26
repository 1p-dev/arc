/**
 * Skill notes -- the three-home model.
 *
 * A skill's accumulated lessons (NOTES.md) live in up to three places, keyed
 * by skill NAME and decoupled from wherever the SKILL.md itself resolves:
 *
 *   1. The agent's own workspace   <workspace>/skills/<name>/NOTES.md
 *      (or next to a workspace-local SKILL.md when the agent carries one)
 *   2. The instance-shared home    ~/.1p/custom-skills/<name>/NOTES.md
 *   3. The project note OVERLAY    projects/<id>/skills/<name>/NOTES.md --
 *      a notes-only directory (no SKILL.md) holding project-scoped lessons
 *      for a skill whose body lives outside the project. Created on demand
 *      by save_memory scope:"project"; written and read through the runtime
 *      store (player-one/plugin-sdk/projects), never by path construction.
 *
 * Attachment is additive, general -> specific: shared, then agent, then
 * project overlay, so the most specific note reads last and wins conflicts
 * in practice (operator-pinned, private-repo/1p/plans/skills-resolution-rearchitecture/).
 *
 * A project-OWNED skill keeps NOTES.md inside its own project bundle. Those
 * notes travel with the project skill and are the only notes attached while
 * that project body wins resolution. This avoids applying same-named shared or
 * agent notes to a different project-specific contract; copying a skill into
 * a project merges any existing overlay into the bundle notes.
 *
 * Notes are NEVER written next to deploy-managed skills (`~/.1p/skills`,
 * `skills-<role>`, `skill-data`): those dirs are overwritten/pruned by
 * skills-sync, and a note there was invisible whenever the same skill resolved
 * from a higher-precedence dir. The one-time sweep that moved legacy NOTES.md
 * out of those dirs was retired on 2026-08-29. Nothing reintroduces them: the
 * `systemNote` backup applier restores into the shared home, never the legacy
 * dirs.
 *
 * A notes folder is created on demand and holds ONLY the NOTES.md -- the
 * skill body is never copied into it. Loaders must therefore treat these
 * homes as note sources only and keep resolving SKILL.md the normal way.
 */

import * as fs from "fs/promises";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import * as path from "path";
import { resolvePlayerOneCustomSkillsDir as getCustomSkillsDir } from "../../canon/paths.js";
import { writeFileAtomic } from "../../infra/atomic-write.js";
import { decodeUtf8ForEdit } from "../../infra/utf8-text-edit.js";
import {
  SKILL_NOTES_MAX_BYTES,
  checkSkillNotesLimit,
  type SkillNotesLimitExceeded,
} from "../../projects/skill-notes-limit.js";

/** Notes read from the applicable homes. A project body is exclusive. */
export interface SkillNoteSources {
  /** Notes bundled with a project-owned skill. */
  project: string | null;
  /** Notes from the agent's own workspace skill folder. */
  user: string | null;
  /** Notes from the instance-shared custom-skills folder. */
  shared: string | null;
}

export interface LimitedSkillNote {
  content: string;
  truncated: boolean;
  sourceBytes: number;
  loadedBytes: number;
  omittedBytes: number;
  limitBytes: number;
}

/**
 * Bound one NOTES.md source at the model-output boundary without changing the
 * stored file. Skill notes are newest-first, so the prefix retains the most
 * recent guidance. StringDecoder withholds an incomplete trailing UTF-8 code
 * point instead of inserting a replacement character.
 */
export function limitSkillNoteForLoad(content: string, limitBytes = SKILL_NOTES_MAX_BYTES): LimitedSkillNote {
  const source = Buffer.from(content, "utf8");
  if (source.byteLength <= limitBytes) {
    return {
      content,
      truncated: false,
      sourceBytes: source.byteLength,
      loadedBytes: source.byteLength,
      omittedBytes: 0,
      limitBytes,
    };
  }
  const decoder = new StringDecoder("utf8");
  const limited = decoder.write(source.subarray(0, limitBytes));
  const loadedBytes = Buffer.byteLength(limited, "utf8");
  return {
    content: limited,
    truncated: true,
    sourceBytes: source.byteLength,
    loadedBytes,
    omittedBytes: source.byteLength - loadedBytes,
    limitBytes,
  };
}

export type SkillNoteWriteResult =
  | { written: true; path: string }
  | { written: false; reason: "duplicate_lesson_recent"; path: string }
  | ({ written: false; reason: "skill_notes_limit_exceeded"; path: string } & SkillNotesLimitExceeded);

export type SkillNotesReplaceResult =
  | { written: true; path: string; cleared: boolean }
  | ({ written: false; reason: "skill_notes_limit_exceeded"; path: string; cleared: false } & SkillNotesLimitExceeded);

async function readIfExists(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, "utf-8");
  } catch {
    return null;
  }
}

/**
 * The notes an entry is about to be added to, or null when there are none yet.
 * Unlike a read for display, a file that is there and cannot be read, or is not
 * UTF-8, throws: the entry would otherwise be written over it.
 */
async function readNotesForAppend(notesPath: string): Promise<string | null> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(notesPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  return decodeUtf8ForEdit(bytes, `${path.basename(path.dirname(notesPath))}/NOTES.md`);
}

/** Shared home for a skill's notes: `~/.1p/custom-skills/<name>/`. */
export function sharedSkillNotesDir(skillName: string): string {
  return path.join(getCustomSkillsDir(), skillName);
}

/**
 * The agent-workspace home for a skill's notes. When the skill itself resolved
 * workspace-locally, notes sit next to that SKILL.md; otherwise the
 * conventional `<workspace>/skills/<name>/` is used (created on save).
 */
export function userSkillNotesDir(skillName: string, workspaceDir: string, workspaceSkillDir?: string): string {
  return workspaceSkillDir ?? path.join(workspaceDir, "skills", skillName);
}

/**
 * Read a skill's notes from both homes. `workspaceSkillDir` is the resolved
 * skill dir when (and only when) the skill resolved workspace-locally.
 * `includeShared: false` is the jailed-agent mode -- sandboxed loads never
 * surface shared notes (other agents' text stays out of jailed contexts).
 */
export async function readSkillNoteSources(
  skillName: string,
  opts: {
    workspaceDir?: string;
    workspaceSkillDir?: string;
    /** Resolved project skill directory. Project notes are exclusive when set. */
    projectSkillDir?: string;
    includeShared?: boolean;
  } = {},
): Promise<SkillNoteSources> {
  if (opts.projectSkillDir) {
    const project = await readIfExists(path.join(opts.projectSkillDir, "NOTES.md"));
    return {
      project: project && project.trim() ? project : null,
      user: null,
      shared: null,
    };
  }
  const includeShared = opts.includeShared !== false;
  let user: string | null = null;
  if (opts.workspaceDir || opts.workspaceSkillDir) {
    const dir = opts.workspaceSkillDir ?? path.join(opts.workspaceDir as string, "skills", skillName);
    user = await readIfExists(path.join(dir, "NOTES.md"));
  }
  const shared = includeShared ? await readIfExists(path.join(sharedSkillNotesDir(skillName), "NOTES.md")) : null;
  return {
    project: null,
    user: user && user.trim() ? user : null,
    shared: shared && shared.trim() ? shared : null,
  };
}

/** Strip the leading `- <date> [<kind>]` boilerplate so dedup compares the lesson text only. */
export function extractLessonBody(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("-")) {
    return null;
  }
  // Remove leading "- ", optional date, optional [kind]
  return trimmed
    .replace(/^-\s*/, "")
    .replace(/^[A-Za-z]+\s+\d+(?:st|nd|rd|th)?\s+\d{4}\s*/, "")
    .replace(/^\d{4}-\d{2}-\d{2}\s*/, "")
    .replace(/^\[[^\]]+\]\s*/, "")
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .trim();
}

/**
 * Called inside the per-file lock after a successful write, with the sha-256 of
 * the file as the writer found it (null when absent) and as it left it (null
 * when the write removed it). Reading the two outside the lock would let another
 * writer slip in between, so whoever records who wrote the file (the fresh
 * check's stamp, T-1207) does it here. Must not throw or await.
 */
export type SkillNotesWrittenHook = (shas: { preSha: string | null; postSha: string | null }) => void;

const shaOfText = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Rough Jaccard similarity over tokens. 1.0 = identical, 0.0 = no overlap. */
export function lessonOverlap(a: string, b: string): number {
  const tokenise = (s: string) => new Set(s.split(/[^a-z0-9_]+/i).filter((t) => t.length >= 3));
  const setA = tokenise(a);
  const setB = tokenise(b);
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }
  let intersect = 0;
  for (const t of setA) {
    if (setB.has(t)) {
      intersect++;
    }
  }
  const union = setA.size + setB.size - intersect;
  return union === 0 ? 0 : intersect / union;
}

/** True when a near-identical lesson already exists in any of `contents`. */
function isDuplicateLesson(entry: string, contents: Array<string | null>): boolean {
  const lessonBody = extractLessonBody(entry);
  if (!lessonBody) {
    return false;
  }
  for (const existing of contents) {
    if (!existing) {
      continue;
    }
    for (const line of existing.split("\n")) {
      const lineBody = extractLessonBody(line);
      if (!lineBody) {
        continue;
      }
      if (lessonOverlap(lessonBody, lineBody) >= 0.6) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Append a lesson entry to `<dir>/NOTES.md`, creating the folder on demand.
 * The file holds only dated bullet entries -- no embedded header (loaders add
 * their own heading). Newest entry goes at the top.
 *
 * Dedup: if a near-identical lesson already exists in the destination OR any
 * `dedupAgainst` content (i.e. the skill's other notes home), the write is
 * skipped. Without this, agents that hit the same mistake repeatedly fill
 * NOTES.md with 20+ paraphrases of one lesson (observed live: a single
 * coordinator wrote 5+ entries about "don't call flow_runs_get with
 * placeholder ids" in one session, polluting future skill loads for every
 * other coordinator).
 *
 * The read-modify-write is serialized per destination path (see withFileLock):
 * an agent can issue two save_memory calls for the same skill in one turn, and
 * the runtime dispatches them concurrently. Without the lock both reads see the
 * same base file and the second write clobbers the first — one lesson silently
 * lost. The lock makes the second append see the first's entry (so dedup works
 * and nothing is dropped). Different files stay concurrent.
 */
export async function appendSkillNote(
  dir: string,
  entry: string,
  dedupAgainst: Array<string | null> = [],
  onWritten?: SkillNotesWrittenHook,
): Promise<SkillNoteWriteResult> {
  const notesPath = path.join(dir, "NOTES.md");
  return withFileLock(notesPath, async () => {
    const existing = await readNotesForAppend(notesPath);
    if (isDuplicateLesson(entry, [existing, ...dedupAgainst])) {
      return { written: false, reason: "duplicate_lesson_recent", path: notesPath };
    }
    const body = (existing ?? "").trimStart();
    const next = body ? `${entry}\n${body}` : `${entry}\n`;
    const limit = checkSkillNotesLimit(existing ?? "", next);
    if (limit) {
      return {
        written: false,
        reason: "skill_notes_limit_exceeded",
        path: notesPath,
        ...limit,
      };
    }
    await writeFileAtomic(notesPath, next);
    onWritten?.({ preSha: existing === null ? null : shaOfText(existing), postSha: shaOfText(next) });
    return { written: true, path: notesPath };
  });
}

/**
 * Replace `<dir>/NOTES.md` wholesale with the supplied text -- the bulk-edit
 * path. After every save_memory skill-note write the current notes are
 * revealed to the agent; it can send back the text to keep (edited, merged,
 * or a subset) and everything omitted is gone. Empty/whitespace text deletes
 * the file. Only NOTES.md is touched: the folder stays, because the
 * agent-workspace home can sit beside a workspace-local SKILL.md.
 */
export async function replaceSkillNotes(
  dir: string,
  content: string,
  onWritten?: SkillNotesWrittenHook,
): Promise<SkillNotesReplaceResult> {
  const notesPath = path.join(dir, "NOTES.md");
  return withFileLock(notesPath, async () => {
    const existing = await readIfExists(notesPath);
    const text = content.trim();
    if (!text) {
      await fs.rm(notesPath, { force: true });
      onWritten?.({ preSha: existing === null ? null : shaOfText(existing), postSha: null });
      return { written: true, path: notesPath, cleared: true };
    }
    const next = `${text}\n`;
    const limit = checkSkillNotesLimit(existing ?? "", next, {
      allowOversizedShrink: true,
    });
    if (limit) {
      return {
        written: false,
        reason: "skill_notes_limit_exceeded",
        path: notesPath,
        cleared: false,
        ...limit,
      };
    }
    await writeFileAtomic(notesPath, next);
    onWritten?.({ preSha: existing === null ? null : shaOfText(existing), postSha: shaOfText(next) });
    return { written: true, path: notesPath, cleared: false };
  });
}

/**
 * Per-path in-process serialization. All skill-note writes happen inside the
 * runtime process, so an in-memory promise chain keyed by absolute path is
 * enough to stop concurrent read-modify-writes to the same file from losing an
 * entry. Cross-process concurrency is out of scope (nothing else writes these).
 */
const fileLocks = new Map<string, Promise<unknown>>();

function withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileLocks.get(key) ?? Promise.resolve();
  // Run fn after prev settles (either way); the next waiter chains off this run.
  const run = prev.then(fn, fn);
  // Store a swallowed tail so a rejection here never poisons the next waiter,
  // and drop the entry once this is the last writer to bound the map.
  const tail = run.then(
    () => {
      if (fileLocks.get(key) === tail) {
        fileLocks.delete(key);
      }
    },
    () => {
      if (fileLocks.get(key) === tail) {
        fileLocks.delete(key);
      }
    },
  );
  fileLocks.set(key, tail);
  return run;
}

// ---------------------------------------------------------------------------
// Entry-aware merge (used by the legacy migration + backup restore)
// ---------------------------------------------------------------------------

interface NoteEntry {
  /** Full entry text: the bullet line plus any continuation lines. */
  text: string;
  /** Parsed entry date (ms epoch) or null when unparseable. */
  date: number | null;
}

/** The `- May 5th 2026 ...` / `- 2026-05-05 ...` date an entry opens with. */
const ENTRY_DATE_PREFIX = /^(?:[A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?\s+\d{4}|\d{4}-\d{2}-\d{2})\s*/;

const MONTH_NUMBER: Record<string, string> = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

/**
 * Parse `- May 5th 2026 ...` / `- 2026-05-05 ...` entry dates to `YYYY-MM-DD`.
 * The written date is normalised rather than turned into a timestamp, so a
 * note keeps the day its author wrote whatever timezone reads it back. An
 * unknown month or an impossible day (`February 30th 2026`) is no date.
 */
function parseEntryDateIso(line: string): string | null {
  let candidate: string | null = null;
  const friendly = line.match(/^-\s*([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?\s+(\d{4})/);
  if (friendly) {
    const month = MONTH_NUMBER[friendly[1].slice(0, 3).toLowerCase()];
    if (!month) {
      return null;
    }
    candidate = `${friendly[3]}-${month}-${friendly[2].padStart(2, "0")}`;
  } else {
    const iso = line.match(/^-\s*(\d{4}-\d{2}-\d{2})/);
    if (iso) {
      candidate = iso[1];
    }
  }
  if (!candidate) {
    return null;
  }
  return Number.isNaN(Date.parse(candidate)) ? null : candidate;
}

/** The same entry date as a sortable timestamp. */
function parseEntryDate(line: string): number | null {
  const iso = parseEntryDateIso(line);
  return iso === null ? null : Date.parse(iso);
}

/** Split NOTES.md content into bullet entries (continuation lines ride along). */
function parseNoteEntries(content: string): NoteEntry[] {
  const entries: NoteEntry[] = [];
  let current: string[] = [];
  const flush = () => {
    const text = current.join("\n").trimEnd();
    if (text.trim()) {
      entries.push({ text, date: parseEntryDate(text.trimStart()) });
    }
    current = [];
  };
  for (const line of content.split("\n")) {
    if (line.trimStart().startsWith("- ")) {
      flush();
      current = [line];
    } else if (current.length > 0) {
      current.push(line);
    } else if (line.trim()) {
      // Stray preamble line (legacy files) -- keep it as its own entry.
      current = [line];
    }
  }
  flush();
  return entries;
}

/**
 * Merge `incoming` NOTES.md content into `existing`, returning the combined
 * file. Incoming entries that near-duplicate an existing lesson are dropped;
 * the rest are interleaved newest-first by entry date (undated entries keep
 * their relative order at the bottom).
 */
export function mergeNoteContents(existing: string, incoming: string): string {
  const existingEntries = parseNoteEntries(existing);
  const incomingEntries = parseNoteEntries(incoming).filter((e) => !isDuplicateLesson(e.text.trimStart(), [existing]));
  const combined = [...existingEntries, ...incomingEntries];
  // Stable sort: dated entries newest-first, undated ones after them.
  const sorted = combined
    .map((e, i) => ({ ...e, i }))
    .toSorted((a, b) => {
      if (a.date === null && b.date === null) {
        return a.i - b.i;
      }
      if (a.date === null) {
        return 1;
      }
      if (b.date === null) {
        return -1;
      }
      return b.date - a.date || a.i - b.i;
    });
  return sorted.map((e) => e.text).join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Reading notes for display (the Skills page)
// ---------------------------------------------------------------------------

/** One stored note, split into the date it was written and what it says. */
export interface SkillNoteEntry {
  /** The lesson text: the entry without its bullet marker or leading date. */
  text: string;
  /** The date the entry opens with, as `YYYY-MM-DD`, or null when it has none. */
  date: string | null;
}

/** Which home a note came from. `agent` is one agent's own workspace. */
export type SkillNoteSourceKind = "shared" | "agent" | "project";

/** One home's notes, newest entry first, the order the file stores them in. */
export interface SkillNoteSourceGroup {
  kind: SkillNoteSourceKind;
  entries: SkillNoteEntry[];
}

/**
 * Split one NOTES.md body into its stored entries. The file is the record, so
 * nothing is reordered here: entries come back in file order, which is
 * newest-first because that is where `appendSkillNote` puts a new one.
 */
export function readSkillNoteEntries(content: string): SkillNoteEntry[] {
  const entries: SkillNoteEntry[] = [];
  for (const entry of parseNoteEntries(content)) {
    const line = entry.text.trimStart();
    const date = parseEntryDateIso(line);
    let text = line.replace(/^-\s*/, "");
    if (date) {
      text = text.replace(ENTRY_DATE_PREFIX, "");
    }
    text = text.trim();
    if (text) {
      entries.push({ text, date });
    }
  }
  return entries;
}

/**
 * Group read note sources for display, general -> specific: shared, then the
 * agent's own, then the project's. That is the order a skill load attaches
 * them in (see tools/load.ts), so a reader sees them the way an agent does.
 * A home holding nothing is left out rather than shown empty.
 */
export function groupSkillNoteSources(sources: SkillNoteSources): SkillNoteSourceGroup[] {
  const groups: SkillNoteSourceGroup[] = [];
  const homes: Array<[SkillNoteSourceKind, string | null]> = [
    ["shared", sources.shared],
    ["agent", sources.user],
    ["project", sources.project],
  ];
  for (const [kind, content] of homes) {
    if (!content?.trim()) {
      continue;
    }
    const entries = readSkillNoteEntries(content);
    if (entries.length > 0) {
      groups.push({ kind, entries });
    }
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Legacy migration -- deploy-managed dirs -> shared home
// ---------------------------------------------------------------------------
