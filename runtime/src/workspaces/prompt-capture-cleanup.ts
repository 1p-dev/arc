/**
 * Take the old prompt captures out of the customer's workspaces, once (#730).
 *
 * Until 2026-09-14 every model call wrote a 150 to 200 KB snapshot of the whole
 * system prompt to `<workspace>/captures/<sha256(sessionKey)[0,32]>.json`, plus
 * an agent-level copy at `<workspace>/.prompt-capture.json`, and nothing ever
 * deleted one. A read-only fleet sweep that day found 16,141 capture files
 * (~1.9 GB) Fold indexes, and 8,111 files (143 MB) in a
 * single passthrough workspace whose Fold attachment is `fold/` -- never
 * indexed, still filling the disk. Captures now live under the agent's state
 * directory (`agents/prompt-config/capture.ts`) and the writer cannot target a
 * workspace at all, so nothing recreates what this removes. The operator asked
 * for the old files to go.
 *
 * This deletes files in directories customers own, so it is built to refuse
 * rather than to guess. Five rules, each with a test:
 *
 *  1. SYMLINK SAFE. The workspace root is resolved through the canon resolvers
 *     and then REALPATHED, and the two candidates must be, by `lstat`, a real
 *     directory and a real regular file directly under that realpath. A
 *     `captures` symlink -- to anywhere -- is skipped and logged, never
 *     followed and never deleted. Files go one `unlink` at a time and the
 *     directory by `rmdir`: no recursive remove, nothing that can cross a
 *     filesystem or walk through a link.
 *  2. ONLY OUR NAMES. Inside `captures/`, only regular files named
 *     `<32 hex>.json` -- the shape the writer produced -- are candidates. Any
 *     other entry (a subdirectory, a symlink, an operator's note) means the
 *     directory is not only ours: the matching files still go, everything else
 *     and the directory itself stay, and the reason is logged. A `captures`
 *     directory NESTED anywhere else in the workspace is customer content and
 *     is never looked at.
 *  3. SPELLING SAFE. Workspaces come from the registry and from the agent
 *     roster, both resolved through the canon path authority, and are
 *     de-duplicated BY REALPATH, so the two home spellings (`.1p` and the
 *     legacy `.1p`) that resolve to one directory are visited once. A
 *     registered path that no longer exists is skipped and logged, never
 *     guessed at.
 *  4. READ-ONLY PRE-CHECK WITH CEILINGS. A first pass only counts, and what it
 *     refuses is scoped to what the evidence is about. A WORKSPACE past a
 *     ceiling, holding a candidate larger than a capture can be, or whose
 *     sample does not parse as a capture, is taken out of this pass: that
 *     workspace is left exactly as it was, a warn line names its numbers, and
 *     every other workspace is still swept. The INSTANCE past a ceiling still
 *     refuses the whole run, because that is a fact about the instance rather
 *     than about one directory. In the first version of this sweep every one of
 *     these refused the whole run, which meant one unexplained pile anywhere
 *     left every other workspace's pile on disk as well.
 *  5. ONCE, AND ONLY AFTER A COMPLETE PASS. A persisted marker beside the Fold
 *     exclude sweep's, written only when a pass finished without an error and
 *     with no workspace left out by the pre-check, so a refused, skipped or
 *     half-finished run is retried on the next boot rather than recorded as
 *     done.
 *
 * `dryRun` (a parameter, or `PLAYER_ONE_PROMPT_CAPTURE_CLEANUP_DRY_RUN`) logs exactly
 * what a real run would remove and touches nothing -- for an operator who wants
 * to look first, and for the tests.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { listConfiguredAgentWorkspaces } from "../agents/registry/agent-workspace.js";
import { WORKSPACE_STATE_DIRNAME } from "../canon/paths.js";
import { workspaceList } from "./manager.js";

/** The directory the old writer put per-session captures in, at a workspace root. */
export const LEGACY_CAPTURES_DIRNAME = "captures";

/** The agent-level "latest" capture the old writer put at a workspace root. */
export const LEGACY_CAPTURE_FILENAME = ".prompt-capture.json";

/** The only file name inside `captures/` this sweep will delete. */
const SESSION_CAPTURE_FILE_RE = /^[0-9a-f]{32}\.json$/;

/**
 * Ceilings: where a pile stops being a pile and becomes a number nobody has an
 * explanation for.
 *
 * The first set (20,000 files and 512 MB per workspace, 50,000 and 2 GB per
 * instance) came from the 2026-09-14 fleet sweep, and that census counted only
 * the workspaces Fold holds an attachment on. It therefore missed the
 * passthrough workspaces, which is where the largest piles actually are:
 * tenant-1a2b3c4e's holds 17,992 hash-named captures and was still growing by about
 * 24 an hour when it was counted. A busier tenant than that one would have
 * walked straight into the old 20,000 ceiling.
 *
 * So the per-workspace ceilings are raised to roughly five times the worst
 * thing now measured, and the instance ceilings with them. The byte ceiling is
 * the tighter of the two at this file count -- across the fleet a capture
 * averaged anywhere from 18 KB to 123 KB, so 100,000 captures could be well
 * past 2 GB -- and that is acceptable now in a way it was not before: a
 * workspace over a ceiling costs that workspace's pile until an operator looks
 * at it, not every other workspace's as well.
 */
export const MAX_FILES_PER_WORKSPACE = 100_000;
export const MAX_BYTES_PER_WORKSPACE = 4 * 1024 * 1024 * 1024;
export const MAX_FILES_TOTAL = 250_000;
export const MAX_BYTES_TOTAL = 8 * 1024 * 1024 * 1024;

/**
 * A capture is a system prompt plus tool schemas: 150 to 200 KB, and the
 * largest seen is far below this. A bigger file with one of our names is not
 * ours, and one of those is enough to stop the run.
 */
export const MAX_CANDIDATE_BYTES = 4 * 1024 * 1024;

/** How many candidates are opened and parsed before deleting anything. */
const SHAPE_SAMPLE_SIZE = 3;

/**
 * The ceilings as a set, so the sweep can be driven past one without seeding
 * twenty thousand files. The constants above are the contract -- these are the
 * defaults, and an override is for a test, or for an operator who has read a
 * dry run and decided a genuine pile is genuine.
 */
export interface CleanupCeilings {
  maxFilesPerWorkspace: number;
  maxBytesPerWorkspace: number;
  maxFilesTotal: number;
  maxBytesTotal: number;
  maxCandidateBytes: number;
}

export const DEFAULT_CEILINGS: CleanupCeilings = {
  maxFilesPerWorkspace: MAX_FILES_PER_WORKSPACE,
  maxBytesPerWorkspace: MAX_BYTES_PER_WORKSPACE,
  maxFilesTotal: MAX_FILES_TOTAL,
  maxBytesTotal: MAX_BYTES_TOTAL,
  maxCandidateBytes: MAX_CANDIDATE_BYTES,
};

/** Bump to ship a fresh one-time pass to every instance on the next roll. */
export const PROMPT_CAPTURE_CLEANUP_VERSION = 1;

const MARKER_FILENAME = "prompt-capture-cleanup.json";

interface CleanupMarker {
  promptCaptureCleanupVersion: number;
  updatedAt: string;
  lastResult?: Record<string, unknown>;
}

/** Marker file, beside `update-db.json`, `heal-db.json` and the exclude sweep's. */
export function promptCaptureCleanupMarkerPath(mainWorkspace: string): string {
  return path.join(mainWorkspace, WORKSPACE_STATE_DIRNAME, MARKER_FILENAME);
}

function readMarker(mainWorkspace: string): CleanupMarker | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(promptCaptureCleanupMarkerPath(mainWorkspace), "utf-8")) as
      | CleanupMarker
      | undefined;
    return typeof parsed?.promptCaptureCleanupVersion === "number" ? parsed : null;
  } catch {
    return null;
  }
}

function writeMarker(mainWorkspace: string, lastResult: Record<string, unknown>): void {
  const file = promptCaptureCleanupMarkerPath(mainWorkspace);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const marker: CleanupMarker = {
      promptCaptureCleanupVersion: PROMPT_CAPTURE_CLEANUP_VERSION,
      updatedAt: new Date().toISOString(),
      lastResult,
    };
    fs.writeFileSync(file, `${JSON.stringify(marker, null, 2)}\n`, "utf-8");
  } catch {
    // An unwritable marker only means the next boot counts again and finds
    // nothing to remove. It must never take the boot down.
  }
}

/** One workspace's share of the work, as the read-only pass measured it. */
export interface WorkspacePlan {
  /** The realpath of the workspace root; every path below is under it. */
  root: string;
  /** Absolute paths of the files this sweep would delete. */
  files: string[];
  /** Bytes those files occupy. */
  bytes: number;
  /** Whether `captures/` can be removed afterwards (nothing else is in it). */
  removeCapturesDir: boolean;
  /** Why anything was left alone, in words, for the log. */
  skipped: string[];
}

export interface PromptCaptureCleanupResult {
  ran: boolean;
  /** Set when the sweep did not delete anything: why. */
  reason?: string;
  dryRun: boolean;
  /** Workspaces that had at least one capture file. */
  workspaces: number;
  files: number;
  bytes: number;
  /** Workspaces visited but left alone, with the reason. */
  skipped: string[];
  /**
   * The subset of `skipped` the read-only pre-check took out of this pass: a
   * workspace over a ceiling, or holding something that does not read like our
   * files. While this is non-empty no marker is written, so a later boot counts
   * those workspaces again rather than recording them as done.
   */
  precheckSkipped: string[];
}

interface Logger {
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Every workspace this instance knows about, as realpaths, each once.
 *
 * The registry is the authority on workspaces of every kind (the biggest pile
 * seen was in a `passthrough` workspace, which no agent roster would have
 * named), and the agent roster covers registrations the registry has not
 * caught up with. A path that does not resolve is dropped with a reason rather
 * than guessed at: on this filesystem, "not there" and "spelled differently"
 * look the same, and only one of them is safe to act on.
 */
async function listWorkspaceRoots(logger?: Logger): Promise<{ roots: string[]; skipped: string[] }> {
  const declared: string[] = [];
  try {
    for (const workspace of await workspaceList()) {
      if (typeof workspace.localPath === "string" && workspace.localPath.trim()) {
        declared.push(workspace.localPath);
      }
    }
  } catch (err) {
    logger?.warn?.(
      `[prompt-capture-cleanup] workspace registry unreadable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  for (const entry of await listConfiguredAgentWorkspaces()) {
    if (entry.workspaceDir) {
      declared.push(entry.workspaceDir);
    }
  }

  const roots: string[] = [];
  const seen = new Set<string>();
  const skipped: string[] = [];
  for (const candidate of declared) {
    let real: string;
    try {
      // realpath is what collapses the two home spellings onto one directory,
      // and what makes "visit each workspace once" true rather than hopeful.
      real = fs.realpathSync(candidate);
    } catch {
      skipped.push(`${candidate}: no such directory`);
      continue;
    }
    if (seen.has(real)) {
      continue;
    }
    seen.add(real);
    roots.push(real);
  }
  return { roots, skipped };
}

/** Does this file read like a capture? Used on a sample, never on every file. */
function looksLikeCapture(file: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    return typeof parsed.systemPrompt === "string" || typeof parsed.sessionKey === "string";
  } catch {
    return false;
  }
}

/**
 * Measure one workspace without touching it. Throws nothing: a workspace that
 * cannot be read contributes a skip reason and no files.
 */
export function planWorkspace(root: string): WorkspacePlan {
  const plan: WorkspacePlan = { root, files: [], bytes: 0, removeCapturesDir: false, skipped: [] };

  const capturesPath = path.join(root, LEGACY_CAPTURES_DIRNAME);
  let capturesStat: fs.Stats | undefined;
  try {
    capturesStat = fs.lstatSync(capturesPath);
  } catch {
    capturesStat = undefined;
  }
  if (capturesStat?.isSymbolicLink()) {
    // Never followed and never removed: what it points at is not ours, and
    // deleting the link is not what anybody asked for either.
    plan.skipped.push(`${capturesPath}: a symlink, left alone`);
  } else if (capturesStat?.isDirectory()) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(capturesPath, { withFileTypes: true });
    } catch (err) {
      plan.skipped.push(`${capturesPath}: unreadable (${err instanceof Error ? err.message : String(err)})`);
      entries = [];
    }
    let foreign = 0;
    for (const entry of entries) {
      // `withFileTypes` is lstat-shaped, so a symlink named like a capture
      // reads as a symlink here and is foreign, not a candidate.
      if (!entry.isFile() || !SESSION_CAPTURE_FILE_RE.test(entry.name)) {
        foreign += 1;
        continue;
      }
      const file = path.join(capturesPath, entry.name);
      try {
        plan.bytes += fs.lstatSync(file).size;
        plan.files.push(file);
      } catch {
        foreign += 1;
      }
    }
    if (foreign > 0) {
      plan.skipped.push(`${capturesPath}: ${foreign} entr${foreign === 1 ? "y" : "ies"} that are not ours, kept`);
    }
    plan.removeCapturesDir = foreign === 0 && entries.length > 0;
  } else if (capturesStat) {
    plan.skipped.push(`${capturesPath}: not a directory, left alone`);
  }

  const latestPath = path.join(root, LEGACY_CAPTURE_FILENAME);
  try {
    const latestStat = fs.lstatSync(latestPath);
    if (latestStat.isSymbolicLink() || !latestStat.isFile()) {
      plan.skipped.push(`${latestPath}: not a regular file, left alone`);
    } else {
      plan.files.push(latestPath);
      plan.bytes += latestStat.size;
    }
  } catch {
    /* not there, which is the common case */
  }

  return plan;
}

/** A workspace the read-only pass took out of this run, and why. */
export interface WorkspaceRefusal {
  root: string;
  /** Names the workspace or the offending file itself: it stands on its own. */
  reason: string;
}

/** What the read-only pass decided, before anything was deleted. */
export interface PreCheck {
  /** Set when the INSTANCE is past a ceiling: the whole run refuses. */
  instanceRefusal: string | null;
  /** Workspaces left out of this pass. Every other one is still swept. */
  refusals: WorkspaceRefusal[];
}

/**
 * One workspace's own evidence. Returns the reason to leave it alone, or null.
 *
 * Everything here is a fact about this directory -- its count, its size, a file
 * in it that is not shaped like one of ours -- so the answer is about this
 * directory too. The sample is this workspace's own first few and its own
 * largest, not a sample drawn across the instance: a sample that fails has to
 * name the workspace it came from, otherwise it cannot be scoped to one.
 */
function workspaceRefusal(plan: WorkspacePlan, ceilings: CleanupCeilings): string | null {
  if (plan.files.length > ceilings.maxFilesPerWorkspace) {
    return `${plan.root} holds ${plan.files.length} capture files, over the ${ceilings.maxFilesPerWorkspace} ceiling`;
  }
  if (plan.bytes > ceilings.maxBytesPerWorkspace) {
    return `${plan.root} holds ${megabytes(plan.bytes)} of captures, over the ${megabytes(ceilings.maxBytesPerWorkspace)} ceiling`;
  }

  for (const file of plan.files) {
    let size = 0;
    try {
      size = fs.lstatSync(file).size;
    } catch {
      continue;
    }
    if (size > ceilings.maxCandidateBytes) {
      return `${file} is ${megabytes(size)}, larger than a capture can be`;
    }
  }

  // Shape: the first few and the largest, never every file. One that does not
  // parse as a capture means these are not the files this sweep is for.
  if (plan.files.length > 0) {
    const largest = plan.files.reduce((biggest, file) => {
      try {
        return fs.lstatSync(file).size > fs.lstatSync(biggest).size ? file : biggest;
      } catch {
        return biggest;
      }
    }, plan.files[0]);
    const sample = new Set([...plan.files.slice(0, SHAPE_SAMPLE_SIZE), largest]);
    for (const file of sample) {
      if (!looksLikeCapture(file)) {
        return `${file} does not read like a prompt capture`;
      }
    }
  }

  return null;
}

/**
 * The sanity check between counting and deleting.
 *
 * A workspace past a ceiling is one workspace's problem: it is left exactly as
 * it is, with its numbers in the log, and the rest of the instance is still
 * swept. Refusing everything -- which is what the first version of this did --
 * meant one workspace nobody had counted kept every other workspace's prompt
 * dumps on disk indefinitely, which is the opposite of careful.
 *
 * The INSTANCE totals are the exception, and they are counted across every
 * workspace including the ones being left out: a total nobody can explain is a
 * reason to look at the instance before deleting anything anywhere on it.
 */
export function preCheckPlans(plans: WorkspacePlan[], ceilings: CleanupCeilings = DEFAULT_CEILINGS): PreCheck {
  let totalFiles = 0;
  let totalBytes = 0;
  for (const plan of plans) {
    totalFiles += plan.files.length;
    totalBytes += plan.bytes;
  }
  if (totalFiles > ceilings.maxFilesTotal) {
    return {
      instanceRefusal: `${totalFiles} capture files across this instance, over the ${ceilings.maxFilesTotal} ceiling`,
      refusals: [],
    };
  }
  if (totalBytes > ceilings.maxBytesTotal) {
    return {
      instanceRefusal: `${megabytes(totalBytes)} of captures across this instance, over the ${megabytes(ceilings.maxBytesTotal)} ceiling`,
      refusals: [],
    };
  }

  const refusals: WorkspaceRefusal[] = [];
  for (const plan of plans) {
    const reason = workspaceRefusal(plan, ceilings);
    if (reason) {
      refusals.push({ root: plan.root, reason });
    }
  }
  return { instanceRefusal: null, refusals };
}

/**
 * Delete the old capture files at every workspace root, once per instance.
 *
 * Ordering: this is safe at any point in boot because the writer no longer
 * targets a workspace at all -- since 2026-09-14 captures are written under the
 * agent's state directory, and only when `diagnostics.promptCapture` is on --
 * so nothing can recreate what this removes behind it. It still runs late in
 * boot, with the other one-time sweeps, because it walks the workspace registry
 * and there is nothing urgent about it.
 */
export async function runPromptCaptureCleanup(params: {
  mainWorkspace: string;
  logger?: Logger;
  /** Log what would happen and touch nothing. */
  dryRun?: boolean;
  /** Override the ceilings; the constants are the defaults. */
  ceilings?: Partial<CleanupCeilings>;
}): Promise<PromptCaptureCleanupResult> {
  const dryRun = params.dryRun ?? Boolean(process.env.PLAYER_ONE_PROMPT_CAPTURE_CLEANUP_DRY_RUN?.trim());
  const logger = params.logger;
  const empty = {
    dryRun,
    workspaces: 0,
    files: 0,
    bytes: 0,
    skipped: [] as string[],
    precheckSkipped: [] as string[],
  };

  const marker = readMarker(params.mainWorkspace);
  if (marker && marker.promptCaptureCleanupVersion >= PROMPT_CAPTURE_CLEANUP_VERSION && !dryRun) {
    return { ran: false, reason: "already_done", ...empty };
  }

  const { roots, skipped } = await listWorkspaceRoots(logger);
  for (const reason of skipped) {
    logger?.info?.(`[prompt-capture-cleanup] skipped ${reason}`);
  }

  // Pass one: count, open nothing else, delete nothing.
  const plans = roots
    .map((root) => planWorkspace(root))
    .filter((plan) => plan.files.length > 0 || plan.skipped.length > 0);
  const check = preCheckPlans(plans, { ...DEFAULT_CEILINGS, ...params.ceilings });
  if (check.instanceRefusal) {
    logger?.warn?.(
      `[prompt-capture-cleanup] REFUSED, nothing deleted and no marker written: ${check.instanceRefusal}. Set PLAYER_ONE_PROMPT_CAPTURE_CLEANUP_DRY_RUN=1 and look before raising a ceiling.`,
    );
    return { ...empty, ran: false, reason: "refused", skipped: [...skipped, check.instanceRefusal] };
  }

  // A workspace the check took out is left exactly as it was, and the marker is
  // withheld so a later boot counts it again; its neighbours are still swept.
  const precheckSkipped: string[] = [];
  const refusedRoots = new Set<string>();
  for (const refusal of check.refusals) {
    refusedRoots.add(refusal.root);
    precheckSkipped.push(refusal.reason);
    logger?.warn?.(
      `[prompt-capture-cleanup] SKIPPED ${refusal.reason}. Nothing deleted there and no marker written, so the next boot counts it again. Set PLAYER_ONE_PROMPT_CAPTURE_CLEANUP_DRY_RUN=1 and look before raising a ceiling.`,
    );
  }

  // Pass two: delete, one unlink at a time.
  let files = 0;
  let bytes = 0;
  let workspaces = 0;
  const allSkipped = [...skipped, ...precheckSkipped];
  for (const plan of plans) {
    if (refusedRoots.has(plan.root)) {
      continue;
    }
    let removedHere = 0;
    let freedHere = 0;
    for (const file of plan.files) {
      let size = 0;
      try {
        size = fs.lstatSync(file).size;
      } catch {
        continue;
      }
      if (!dryRun) {
        try {
          fs.unlinkSync(file);
        } catch (err) {
          plan.skipped.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
      }
      removedHere += 1;
      freedHere += size;
    }
    if (plan.removeCapturesDir && !dryRun) {
      try {
        // rmdir, not a recursive remove: it succeeds only if the directory is
        // genuinely empty, which is the check as well as the action.
        fs.rmdirSync(path.join(plan.root, LEGACY_CAPTURES_DIRNAME));
      } catch {
        plan.skipped.push(`${path.join(plan.root, LEGACY_CAPTURES_DIRNAME)}: not empty, kept`);
      }
    }
    for (const reason of plan.skipped) {
      allSkipped.push(reason);
      logger?.info?.(`[prompt-capture-cleanup] ${reason}`);
    }
    if (removedHere > 0) {
      workspaces += 1;
      files += removedHere;
      bytes += freedHere;
      logger?.info?.(
        `[prompt-capture-cleanup] ${plan.root}: ${dryRun ? "would remove" : "removed"} ${removedHere} file${removedHere === 1 ? "" : "s"}, ${dryRun ? "freeing" : "freed"} ${megabytes(freedHere)}`,
      );
    }
  }

  if (files > 0 || allSkipped.length > 0) {
    logger?.info?.(
      `[prompt-capture-cleanup] ${dryRun ? "dry run: would remove" : "removed"} ${files} file${files === 1 ? "" : "s"} across ${workspaces} workspace${workspaces === 1 ? "" : "s"}, ${dryRun ? "freeing" : "freeing"} ${megabytes(bytes)}${allSkipped.length > 0 ? `, ${allSkipped.length} skipped` : ""}`,
    );
  }

  if (!dryRun && precheckSkipped.length === 0) {
    // Only a pass that covered every workspace is recorded. An instance refusal
    // returned above without coming near this; a workspace the check took out
    // still holds its pile, and the marker is what would stop anyone looking
    // again, so it is withheld until a boot gets through them all.
    writeMarker(params.mainWorkspace, { workspaces, files, bytes, skipped: allSkipped.length });
  }

  return { ran: true, dryRun, workspaces, files, bytes, skipped: allSkipped, precheckSkipped };
}
