// Pure helpers for cloud mount-point validation: path normalisation,
// overlap/nesting detection between shares, scheduled-sync backoff, and
// client-facing sync-error classification.
// No I/O and no clock reads -- callers pass everything in, so every rule here is
// exercised directly by a unit test rather than through a sync. Keep the runtime
// dependencies to the truncation helper alone: this module is on the
// `player-one-workspaces` seam, so anything imported here is loaded by the plugin
// graph too (the type-only import below is erased and adds nothing).

import { truncateForModel } from "../infra/truncate-for-model.js";
import type { MountMirrorWarning, SyncDirection, SyncOperationStatus } from "../orchestration/types.js";

// ---------------------------------------------------------------------------
// Sync-error classification -- raw rclone output is operator/debug material;
// clients get a tidy sentence and a severity kind.
// ---------------------------------------------------------------------------

/**
 * The listing mode a mount is pinned to. Absent (null) means rclone's recursive
 * listing (`--fast-list`), which is one API round trip per directory tree and
 * the reason a whole-Drive pass takes seconds rather than minutes -- but it
 * holds the entire listing in memory, and on a big enough folder that is what
 * the sync dies of. "walk" is the folder-by-folder listing: slower, flat
 * memory, and set only on the mount whose listing actually failed.
 */
export const MOUNT_LISTING_WALK = "walk";

/** Appended to the failure that caused the fallback, so the operator sees why. */
export const WALK_FALLBACK_NOTE =
  "This folder is now listed folder by folder instead of all at once, which uses far less memory and is slower. A full resync clears that.";

export type SyncErrorKind =
  /** Another sync of the same pair was already running -- benign, not a failure. */
  | "collision"
  | "permissions"
  /** Bisync lost/never had its baseline and needs --resync. */
  | "baseline"
  /**
   * rclone stopped an ordinary two-way pass because more than --max-delete
   * percent of files had gone from one side. Nothing was changed; this is the
   * guard working, not a failure (#557).
   */
  | "mass_delete_guard"
  | "auth"
  | "throttled"
  | "network"
  | "service"
  | "too_large"
  /** The gateway stopped the sync at its memory ceiling. Not the user's doing. */
  | "memory_ceiling"
  /** The sync was postponed: the instance had no room to start it. */
  | "waiting_memory"
  | "unknown";

/**
 * The only errors that mean "this pair has no usable baseline". Both readers of
 * this fact use it: {@link classifySyncError}, which promises the operator an
 * automatic re-baseline, and {@link syncErrorNeedsResync}, which is what makes
 * that promise true. Matching them on one constant is what stops the sentence
 * and the behaviour drifting apart.
 *
 * `bisync aborted` is deliberately NOT here: it is bisync's wording for every
 * abort, including the mass-delete guard below (#557).
 */
const MISSING_BASELINE_RE = /--resync|cannot find prior|empty prior listing/i;

/**
 * rclone stopped an ordinary pass because more than `--max-delete` percent of
 * files had gone from one side ("too many deletes (>50%, 12 of 20) on Path1 …",
 * cmd/bisync/deltas.go). Matched loosely because the wording is not an API.
 */
const MASS_DELETE_GUARD_RE = /too many deletes|max.?delete/i;

/**
 * Does this failure mean the pair must be re-baselined?
 *
 * A mass-delete abort must answer NO however it is worded: re-running it with
 * `--resync` would answer a refusal to delete half a folder by copying the
 * missing files back, burying the very signal the guard exists to raise (#557).
 */
export function syncErrorNeedsResync(errMsg?: string | null): boolean {
  if (!errMsg) {
    return false;
  }
  if (MASS_DELETE_GUARD_RE.test(errMsg)) {
    return false;
  }
  return MISSING_BASELINE_RE.test(errMsg);
}

export type ClassifiedSyncError = {
  kind: SyncErrorKind;
  /** Client-facing sentence. */
  message: string;
  /** ANSI-stripped raw text for the details/debug affordance. */
  detail: string;
};

export const WORKSPACE_MOUNT_CAPACITY_WARNING_FRACTION = 0.2;
export const WORKSPACE_MOUNT_CAPACITY_BLOCK_FRACTION = 0.95;

export type WorkspaceMountCapacityDecision = "ok" | "warn" | "block";

export function assessWorkspaceMountCapacity(
  remoteBytes: number,
  availableBytes: number,
): { decision: WorkspaceMountCapacityDecision; fractionOfAvailable: number } {
  if (!Number.isFinite(remoteBytes) || remoteBytes < 0) {
    throw new Error("Cloud folder size is invalid.");
  }
  if (!Number.isFinite(availableBytes) || availableBytes < 0) {
    throw new Error("Available workspace storage is invalid.");
  }
  const fractionOfAvailable = availableBytes === 0 ? Number.POSITIVE_INFINITY : remoteBytes / availableBytes;
  if (fractionOfAvailable >= WORKSPACE_MOUNT_CAPACITY_BLOCK_FRACTION) {
    return { decision: "block", fractionOfAvailable };
  }
  if (fractionOfAvailable > WORKSPACE_MOUNT_CAPACITY_WARNING_FRACTION) {
    return { decision: "warn", fractionOfAvailable };
  }
  return { decision: "ok", fractionOfAvailable };
}

/** Strip ANSI colour codes (rclone bakes terminal colours into its errors). */
export function stripAnsiCodes(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b?\[[0-9;]{1,9}m/g, "");
}

export function classifySyncError(raw: string | undefined | null): ClassifiedSyncError | null {
  if (!raw || !raw.trim()) {
    return null;
  }
  const detail = stripAnsiCodes(raw).trim();
  const lower = detail.toLowerCase();

  if (lower.includes("prior lock file found")) {
    return {
      kind: "collision",
      message: "Skipped — another sync of this folder was already running.",
      detail,
    };
  }
  if (/insufficientparentpermissions|insufficient permissions for the specified parent/.test(lower)) {
    return {
      kind: "permissions",
      message:
        "Failed: Google Drive is connected, but this account cannot create folders here. Give it Editor access, or Content manager or Manager access for a Shared Drive, then sync again.",
      detail,
    };
  }
  if (/\beacces\b|\beperm\b|permission denied/.test(lower)) {
    return {
      kind: "permissions",
      message:
        "Failed — a file was not writable. If this workspace synced before, the sync service may be running as the wrong user.",
      detail,
    };
  }
  if (/unauthorized|invalid_grant|token (has )?expired|401|oauth/.test(lower)) {
    return {
      kind: "auth",
      message: "Failed — the cloud account needs to be re-connected.",
      detail,
    };
  }
  if (/rate ?limit|too many requests|429|quota exceeded|userratelimitexceeded/.test(lower)) {
    return {
      kind: "throttled",
      message: "Delayed — the cloud provider is rate-limiting; the sync will retry.",
      detail,
    };
  }
  if (
    /no such host|connection refused|connection reset|network is unreachable|timeout|couldn'?t connect|context deadline exceeded/.test(
      lower,
    )
  ) {
    return {
      kind: "network",
      message: "Failed — could not reach the cloud provider (network problem).",
      detail,
    };
  }
  if (lower.includes("rclone_memory_ceiling_exceeded")) {
    // Ours, not rclone's: the watchdog killed the run. Say what happened and
    // what follows, because the fallback is automatic and the next pass looks
    // different (see MOUNT_LISTING_WALK).
    return {
      kind: "memory_ceiling",
      message:
        "Stopped — this folder needed more memory than a sync is allowed. " +
        "Nothing was lost; the next pass lists the folder in smaller pieces, which is slower but fits.",
      detail,
    };
  }
  if (lower.startsWith("waiting for memory")) {
    return {
      kind: "waiting_memory",
      message: detail,
      detail,
    };
  }
  if (lower.includes("rclone_job_reaped_outcome_unknown") || lower.includes("rclone_job_evicted_before_completion")) {
    // Not a failure: rclone only reaps FINISHED jobs, so the transfer ended --
    // usually fine -- and its result expired before it was read (typically a
    // runtime restart mid-sync). Both spellings are the same event; the older
    // one is what rows written before the #417 fix carry.
    return {
      kind: "service",
      message:
        "Result unconfirmed — the sync finished but its outcome expired before it could be read (usually a restart). The next sync settles it.",
      detail,
    };
  }
  // Before the baseline matcher below, which would otherwise claim this on the
  // shared "bisync aborted" wording and tell the operator it re-baselines
  // itself. rclone's text is
  // "too many deletes (>50%, 12 of 20) on Path1 <fs>. Run with --force if desired."
  // (cmd/bisync/deltas.go, excessDeletes). Matched loosely because the wording
  // is not an API; an abort we cannot recognise falls through to `unknown` with
  // its raw text, which is honest, rather than to a wrong reassurance (#557).
  if (MASS_DELETE_GUARD_RE.test(lower)) {
    return {
      kind: "mass_delete_guard",
      message:
        "Stopped on purpose — more than half the files on one side had gone, so nothing was changed. " +
        "This is a safety check, not a failure. If the deletion was intended, sync again to let it through; " +
        "if it was not, the other side still has the files.",
      detail,
    };
  }
  // The same phrases `needsResync` acts on (workspace-manager.ts), deliberately:
  // this sentence promises an automatic re-baseline, so it must be claimed only
  // where one actually follows. `bisync aborted` was here and is not, because it
  // is bisync's wording for every abort -- including the mass-delete guard above,
  // and anything upstream adds later. An abort we cannot place keeps its own text
  // rather than a reassurance that no longer matches what happens (#557).
  if (MISSING_BASELINE_RE.test(lower)) {
    return {
      kind: "baseline",
      message: "Needs a fresh baseline — the sync will re-baseline automatically, or use Full resync.",
      detail,
    };
  }
  if (/too large|workspace_zip_too_large|file size limit/.test(lower)) {
    return {
      kind: "too_large",
      message: "Failed — an item exceeds the size limit.",
      detail,
    };
  }
  return {
    kind: "unknown",
    message: `Failed — ${truncateForModel(detail, 140, { what: "detail" })}`,
    detail,
  };
}

/**
 * Has this two-way mount ever established a baseline?
 *
 * A bisync pass that runs with `--resync` cannot delete anything: rclone's
 * documented behaviour is to make both sides "a matching superset", copying
 * files unique to either side to the other. The first pass of a pair legitimately
 * re-baselines, and after it succeeds the pair syncs normally and deletions
 * propagate. But a pass whose outcome is never confirmed -- a runtime restart
 * with the row left running, or a poll past rclone's job-expiry window -- is
 * recorded `unknown`, which establishes no baseline, so the NEXT pass
 * re-baselines too. A mount stuck in that loop is additive for ever: every
 * deletion on either side is undone by the next pass, every pass reports
 * success, and the mirror only grows (#492).
 *
 * Pass the mount's recent settled passes, newest first. Returns the warning when
 * every one of them re-baselined, which is exactly "this pair has never
 * baselined"; returns null for a one-way mount, for a pair that has baselined,
 * and while there is not yet enough history to tell.
 */
export function assessMountMirror(params: {
  direction: SyncDirection;
  /** Settled passes for this mount, newest first: `running` rows are not evidence. */
  recentPasses: Array<{ status: SyncOperationStatus; resync?: boolean }>;
  /** Passes that must all be re-baselines before we say so. */
  minimumPasses?: number;
}): MountMirrorWarning | null {
  if (params.direction !== "bisync") {
    return null;
  }
  const settled = params.recentPasses.filter((pass) => pass.status !== "running");
  const minimum = params.minimumPasses ?? MIRROR_WARNING_MIN_PASSES;
  if (settled.length < minimum) {
    return null;
  }
  // A single successful ordinary pass means the pair is baselined and deletions
  // are propagating; nothing to warn about however many re-baselines preceded it.
  if (settled.some((pass) => pass.status === "done" && !pass.resync)) {
    return null;
  }
  const resyncPasses = settled.filter((pass) => pass.resync).length;
  if (resyncPasses < minimum) {
    return null;
  }
  return {
    kind: "never_baselined",
    resyncPasses,
    message:
      "This two-way folder has never finished a normal sync, so every pass re-baselines it. " +
      "A re-baseline copies files that are missing from either side and deletes nothing, " +
      "so files deleted in one place keep coming back from the other and the folder only grows. " +
      "Nothing is lost; what is shown is out of date.",
  };
}

/**
 * Settled passes that must all be re-baselines before the mirror warning is
 * raised. Two: one re-baseline is the legitimate first pass of every new pair,
 * and a second says the first one never established anything.
 */
const MIRROR_WARNING_MIN_PASSES = 2;

/**
 * The name rclone gives a bisync pair's state files.
 *
 * Mirrors rclone's own derivation (`cmd/bisync/bilib/canonical.go`): each side is
 * turned into an argument string with a trailing slash, stripped of leading and
 * trailing slashes, every one of `[\s\\/:?*]` replaced with `_`, any
 * `{hexstring}` config suffix removed, and the two joined with `..`. The listing
 * files are then `<workdir>/<session>.path1.lst` and `.path2.lst`.
 *
 * **This is not a stable API.** bisync's workdir layout and session naming are
 * internal to rclone and have changed before. Every caller therefore treats a
 * name that does not resolve as "no baseline", which is the answer we gave
 * before asking at all -- see {@link rcloneHasBisyncBaseline}. A future rclone
 * change degrades us to re-baselining, never to a confident wrong answer.
 */
export function bisyncSessionName(path1: string, path2: string): string {
  return `${canonicalBisyncPath(path1)}..${canonicalBisyncPath(path2)}`;
}

/** One side of the pair, canonicalised as rclone does. */
function canonicalBisyncPath(fsPath: string): string {
  const withSlash = fsPath.endsWith("/") ? fsPath : `${fsPath}/`;
  const trimmed = withSlash.replace(/^[\\/]+/, "").replace(/[\\/]+$/, "");
  const canonical = trimmed.replace(/[\s\\/:?*]/g, "_");
  return stripHexSuffix(canonical);
}

/** rclone drops the first `{hexstring}` suffix so backend flags cannot change the name. */
function stripHexSuffix(path: string): string {
  const open = path.indexOf("{");
  const close = path.indexOf("}");
  if (open >= 0 && close > open) {
    return path.slice(0, open) + path.slice(close + 1);
  }
  return path;
}

export type MountPathInfo = {
  id: string;
  workspaceId: string;
  remoteId: string;
  remotePath: string;
  localSubPath: string;
  label?: string;
};

export type MountOverlapRelation = "same" | "inside" | "contains";

export type MountOverlapConflict = {
  mount: MountPathInfo;
  side: "local" | "remote";
  relation: MountOverlapRelation;
};

export type MountOverlapResult = {
  /** Same-workspace overlaps (either side). Any entry means the add must be rejected. */
  conflicts: MountOverlapConflict[];
  /** Same-remote overlaps in OTHER workspaces. Legitimate but risky -- surface as warnings. */
  crossWorkspaceOverlaps: MountOverlapConflict[];
};

/**
 * Normalise a mount path (remote cloud path or workspace-relative sub-path):
 * unify separators, collapse duplicate slashes, strip leading/trailing slashes.
 * "" is a valid result and means "root". Throws on `.`/`..` segments -- mount
 * paths are stored and compared verbatim, traversal has no meaning here.
 */
export function cleanMountPath(raw: string | undefined | null): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!cleaned) {
    return "";
  }
  const segments = cleaned.split("/").map((segment) => segment.trim());
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new Error("Folder paths cannot contain '.' or '..' segments.");
  }
  return segments.join("/");
}

function segmentsOf(path: string): string[] {
  return path ? path.split("/") : [];
}

/**
 * Relation of path `a` to path `b` ("" = root):
 * "same" (equal), "inside" (a is a descendant of b), "contains" (b is a
 * descendant of a), or null when the subtrees are disjoint.
 */
export function pathRelation(a: string, b: string): MountOverlapRelation | null {
  const segsA = segmentsOf(a);
  const segsB = segmentsOf(b);
  const shared = Math.min(segsA.length, segsB.length);
  for (let i = 0; i < shared; i++) {
    if (segsA[i] !== segsB[i]) {
      return null;
    }
  }
  if (segsA.length === segsB.length) {
    return "same";
  }
  return segsA.length > segsB.length ? "inside" : "contains";
}

/**
 * Detect overlaps between a candidate mount and the existing mounts.
 * A share must never sit inside (or swallow, or duplicate) another share:
 * - local side, same workspace: two mounts whose local folders nest would sync
 *   the same files through two pairs.
 * - remote side, same remote account: two mounts whose cloud folders nest
 *   replicate the same content into two places and ping-pong changes.
 * Cross-workspace remote overlaps are reported separately as warnings.
 */
export function findMountOverlaps(
  candidate: { workspaceId: string; remoteId: string; remotePath: string; localSubPath: string },
  existing: MountPathInfo[],
): MountOverlapResult {
  const conflicts: MountOverlapConflict[] = [];
  const crossWorkspaceOverlaps: MountOverlapConflict[] = [];

  for (const mount of existing) {
    if (mount.workspaceId === candidate.workspaceId) {
      const localRelation = pathRelation(candidate.localSubPath, mount.localSubPath);
      if (localRelation) {
        conflicts.push({ mount, side: "local", relation: localRelation });
        continue;
      }
    }
    if (mount.remoteId === candidate.remoteId) {
      const remoteRelation = pathRelation(candidate.remotePath, mount.remotePath);
      if (remoteRelation) {
        if (mount.workspaceId === candidate.workspaceId) {
          conflicts.push({ mount, side: "remote", relation: remoteRelation });
        } else {
          crossWorkspaceOverlaps.push({ mount, side: "remote", relation: remoteRelation });
        }
      }
    }
  }

  return { conflicts, crossWorkspaceOverlaps };
}

function describePath(path: string): string {
  return path ? `"${path}"` : "the root folder";
}

function mountDisplayName(mount: MountPathInfo): string {
  return mount.label ? `"${mount.label}"` : describePath(mount.remotePath);
}

/** Human-readable rejection message for the first (most relevant) conflict. */
export function describeMountConflict(conflict: MountOverlapConflict): string {
  const { mount, side, relation } = conflict;
  const existingName = mountDisplayName(mount);
  if (side === "local") {
    const existingLocal = describePath(mount.localSubPath);
    if (relation === "same") {
      return `This workspace folder is already synced to the cloud folder ${existingName}. Detach it first or pick a different folder.`;
    }
    if (relation === "inside") {
      return `This workspace folder is inside ${existingLocal}, which is already synced to ${existingName}. Shares cannot be nested inside other shares.`;
    }
    return `This workspace folder contains ${existingLocal}, which is already synced to ${existingName}. Shares cannot contain other shares.`;
  }
  const existingRemote = describePath(mount.remotePath);
  if (relation === "same") {
    return `The cloud folder ${existingRemote} is already synced into this workspace. Detach it first or pick a different folder.`;
  }
  if (relation === "inside") {
    return `This cloud folder is inside ${existingRemote}, which is already synced into this workspace. Shares cannot be nested inside other shares.`;
  }
  return `This cloud folder contains ${existingRemote}, which is already synced into this workspace. Shares cannot contain other shares.`;
}

// ---------------------------------------------------------------------------
// Default local container path for attached cloud folders
// ---------------------------------------------------------------------------

/**
 * Display labels for storage providers. Twin of PROVIDER_LABELS in
 * ui/src/components/workspace/cloudMountPaths.ts -- keep the two in sync.
 * Kept as a local map (not derived from workspace-sync's PROVIDERS) so this
 * file stays dependency-free.
 */
const PROVIDER_LABELS: Record<string, string> = {
  gdrive: "Google Drive",
  dropbox: "Dropbox",
  onedrive: "OneDrive",
  box: "Box",
  webdav: "WebDAV",
  s3: "S3 storage",
  sftp: "SFTP",
};

/**
 * Local container folder name for a remote's synced folders, e.g. "Google Drive".
 * Cloud paths mirror underneath it, so a share never lands on the workspace root.
 * Twin of remoteContainerName in ui/src/components/workspace/cloudMountPaths.ts.
 */
export function remoteContainerName(remote: { label?: string | null; provider: string }): string {
  const base = ((remote.label ?? "") || PROVIDER_LABELS[remote.provider] || remote.provider).trim() || "Cloud Drive";
  return base.replace(/[\\/]+/g, "-");
}

/**
 * Workspace-relative default local sub-path for a cloud folder synced under
 * the remote's container. Twin of localSubPathFor in cloudMountPaths.ts.
 */
export function defaultLocalSubPathFor(
  remote: { label?: string | null; provider: string },
  remotePath: string,
): string {
  const container = remoteContainerName(remote);
  return remotePath ? `${container}/${remotePath}` : container;
}

// ---------------------------------------------------------------------------
// Scheduled-sync backoff
// ---------------------------------------------------------------------------

export const WORKSPACE_SYNC_FAILURE_CIRCUIT_THRESHOLD = 6;

export function isScheduledSyncCircuitOpen(consecutiveFailures: number): boolean {
  return consecutiveFailures >= WORKSPACE_SYNC_FAILURE_CIRCUIT_THRESHOLD;
}

/**
 * Backoff window for scheduler-driven syncs of a mount that keeps failing.
 * Manual "sync now" is never subject to this -- only automatic syncs.
 * Returns the minimum quiet period since the last attempt, in ms, or Infinity
 * once the failure circuit is open.
 */
export function scheduledSyncBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures < 3) {
    return 0;
  }
  if (!isScheduledSyncCircuitOpen(consecutiveFailures)) {
    return 10 * 60 * 1000;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Duration-aware pacing for scheduled syncs: after a finished pass, wait at
 * least twice that pass's duration before the scheduler starts the next one
 * (capped at an hour). A whole-drive bisync re-checks every file each pass --
 * ~4 minutes on a 17k-file drive against a 5-minute schedule left the mount
 * showing "syncing…" ~80% of wall-clock time (seen live on mai, 2026-07-07).
 * A seconds-long pass yields a pacing gap far below the schedule interval, so
 * small mounts keep their normal freshness. The cap keeps one huge pass
 * (e.g. the initial baseline) from stalling the schedule for many hours.
 * Manual syncs bypass pacing entirely.
 */
export function scheduledSyncPacingMs(lastDurationMs: number | null | undefined): number {
  if (typeof lastDurationMs !== "number" || !Number.isFinite(lastDurationMs) || lastDurationMs <= 0) {
    return 0;
  }
  return Math.min(2 * lastDurationMs, 60 * 60 * 1000);
}

/**
 * Should the scheduler skip this mount for now? `lastAttemptAtMs` is the start
 * time of the most recent sync operation; `lastCompletedAtMs`/`lastDurationMs`
 * describe the most recent FINISHED operation (any status) and drive the
 * duration-aware pacing above. Failure backoff and pacing are independent --
 * either can skip the tick.
 */
export function shouldSkipScheduledSync(input: {
  consecutiveFailures: number;
  lastAttemptAtMs: number | null;
  nowMs: number;
  lastCompletedAtMs?: number | null;
  lastDurationMs?: number | null;
}): boolean {
  if (isScheduledSyncCircuitOpen(input.consecutiveFailures)) {
    return true;
  }
  const backoff = scheduledSyncBackoffMs(input.consecutiveFailures);
  if (backoff > 0 && input.lastAttemptAtMs !== null && input.nowMs - input.lastAttemptAtMs < backoff) {
    return true;
  }
  const pacing = scheduledSyncPacingMs(input.lastDurationMs);
  if (pacing > 0 && typeof input.lastCompletedAtMs === "number" && input.nowMs - input.lastCompletedAtMs < pacing) {
    return true;
  }
  return false;
}
