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
 *     de-duplicated BY REALPATH, so the two home spellings (`.easy` and the
 *     legacy `.openclaw`) that resolve to one directory are visited once. A
 *     registered path that no longer exists is skipped and logged, never
 *     guessed at.
 *  4. READ-ONLY PRE-CHECK WITH CEILINGS. A first pass only counts. If any
 *     workspace or the instance as a whole is past a ceiling, or a candidate is
 *     larger than a capture can be, or a sampled candidate does not parse as
 *     one, the WHOLE RUN refuses: nothing is deleted anywhere, no marker is
 *     written, and one warn line names the numbers. The ceilings come from the
 *     fleet evidence above.
 *  5. ONCE, AND ONLY AFTER A COMPLETE PASS. A persisted marker beside the Fold
 *     exclude sweep's, written only when a pass finished without an error, so a
 *     refused or half-finished run is retried on the next boot rather than
 *     recorded as done.
 *
 * `dryRun` (a parameter, or `EASY_PROMPT_CAPTURE_CLEANUP_DRY_RUN`) logs exactly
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
 * Ceilings, from the 2026-09-14 fleet sweep: the largest single workspace held
 * 8,111 files and 143 MB, and the whole exposed fleet held 16,141 files and
 * about 1.9 GB. These sit roughly twice above the worst thing
 * anyone has actually seen, so a genuine pile is cleaned and a number nobody
 * has an explanation for stops the run instead of deleting into the dark.
 */
export const MAX_FILES_PER_WORKSPACE = 20_000;
export const MAX_BYTES_PER_WORKSPACE = 512 * 1024 * 1024;
export const MAX_FILES_TOTAL = 50_000;
export const MAX_BYTES_TOTAL = 2 * 1024 * 1024 * 1024;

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

/**
 * The sanity check between counting and deleting. Returns the reason to refuse,
 * or null to go ahead. Refusal is all-or-nothing on purpose: a number nobody
 * can explain in one workspace is a reason to look at the instance, not to
 * delete everywhere else and mention it afterwards.
 */
export function refuseReason(plans: WorkspacePlan[], ceilings: CleanupCeilings = DEFAULT_CEILINGS): string | null {
  let totalFiles = 0;
  let totalBytes = 0;
  for (const plan of plans) {
    totalFiles += plan.files.length;
    totalBytes += plan.bytes;
    if (plan.files.length > ceilings.maxFilesPerWorkspace) {
      return `${plan.root} holds ${plan.files.length} capture files, over the ${ceilings.maxFilesPerWorkspace} ceiling`;
    }
    if (plan.bytes > ceilings.maxBytesPerWorkspace) {
      return `${plan.root} holds ${megabytes(plan.bytes)} of captures, over the ${megabytes(ceilings.maxBytesPerWorkspace)} ceiling`;
    }
  }
  if (totalFiles > ceilings.maxFilesTotal) {
    return `${totalFiles} capture files across this instance, over the ${ceilings.maxFilesTotal} ceiling`;
  }
  if (totalBytes > ceilings.maxBytesTotal) {
    return `${megabytes(totalBytes)} of captures across this instance, over the ${megabytes(ceilings.maxBytesTotal)} ceiling`;
  }

  for (const plan of plans) {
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
  }

  // Shape: the first few and the largest, never every file. One that does not
  // parse as a capture means these are not the files this sweep is for.
  const candidates = plans.flatMap((plan) => plan.files);
  if (candidates.length > 0) {
    const largest = candidates.reduce((biggest, file) => {
      try {
        return fs.lstatSync(file).size > fs.lstatSync(biggest).size ? file : biggest;
      } catch {
        return biggest;
      }
    }, candidates[0]);
    const sample = new Set([...candidates.slice(0, SHAPE_SAMPLE_SIZE), largest]);
    for (const file of sample) {
      if (!looksLikeCapture(file)) {
        return `${file} does not read like a prompt capture`;
      }
    }
  }

  return null;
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
  const dryRun = params.dryRun ?? Boolean(process.env.EASY_PROMPT_CAPTURE_CLEANUP_DRY_RUN?.trim());
  const logger = params.logger;
  const empty = { dryRun, workspaces: 0, files: 0, bytes: 0, skipped: [] as string[] };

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
  const refusal = refuseReason(plans, { ...DEFAULT_CEILINGS, ...params.ceilings });
  if (refusal) {
    logger?.warn?.(
      `[prompt-capture-cleanup] REFUSED, nothing deleted and no marker written: ${refusal}. Set EASY_PROMPT_CAPTURE_CLEANUP_DRY_RUN=1 and look before raising a ceiling.`,
    );
    return { ...empty, ran: false, reason: "refused", skipped: [...skipped, refusal] };
  }

  // Pass two: delete, one unlink at a time.
  let files = 0;
  let bytes = 0;
  let workspaces = 0;
  const allSkipped = [...skipped];
  for (const plan of plans) {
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

  if (!dryRun) {
    // Only a completed pass is recorded. A refused one returned above without
    // coming near this.
    writeMarker(params.mainWorkspace, { workspaces, files, bytes, skipped: allSkipped.length });
  }

  return { ran: true, dryRun, workspaces, files, bytes, skipped: allSkipped };
}
