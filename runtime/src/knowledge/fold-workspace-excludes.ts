/**
 * Keep prompt captures out of Fold (#730).
 *
 * Every session used to write a full LLM input capture -- system prompt plus
 * tool schemas, 150 to 200 KB of it -- to `<workspace>/captures/<hash>.json`,
 * and the agent-level "latest" copy to `<workspace>/.prompt-capture.json`. A
 * workspace attached at its ROOT indexes both. Fold's chunker finds no
 * structure to split a capture on, falls back to about a dozen byte cuts and
 * summarises every one of them through its LLM provider, which on Player One is the
 * gateway itself: indexing debug data competes for the model capacity users
 * are waiting on. On one production tenant 183 of 292 indexed files in a
 * workspace were captures, and a reindex pushed the main lane to ~180 queued
 * requests with ~25 minute waits.
 *
 * Two halves:
 *
 *  - `FOLD_WORKSPACE_ROOT_EXCLUDES` is what a root attachment carries from
 *    birth (`foldAttach`). A `fold/` subdir attachment gets nothing from here:
 *    captures live at the workspace root, and a pattern naming them inside a
 *    project that only indexes `fold/` would describe an exclusion that does
 *    not exist.
 *  - `runFoldCaptureExcludeSweep` migrates the attachments that predate the
 *    default -- the legacy roots carrying `exclude: []`. It CHANGES the
 *    project's exclude list, which is a source change; Fold queues its own
 *    reindex off a pattern change and that is its decision to make. This sweep
 *    reads no status, no stats and no health, and queues no indexing itself:
 *    a reading of Fold may be reported and must never buy indexing work
 *    (operator, 2026-09-03, #681). It runs ONCE per instance, gated by a
 *    persisted marker, so a roll does not re-patch (and re-trigger) forever.
 *
 * Already-indexed captures are NOT removed by any of this. Excluding a path
 * stops Fold indexing it again; the memories already written stay until
 * somebody rebuilds the project, which is an operator action (the Memories
 * page's Rescan / full re-index, `memory_system_rebuild_fold`, `fold.reindex`)
 * and deliberately not something boot does on its own.
 *
 * The patterns are spelled out here and imported from nowhere. They name the
 * OLD location: since 2026-09-14 captures are written under the agent's state
 * directory instead of its workspace (`agents/prompt-config/capture.ts`), and
 * `runPromptCaptureCleanup` deletes what the workspace roots still hold.
 * The excludes stay anyway, as belt and braces for a tenant that rolls into
 * this release with the files still on disk and a reindex already queued.
 * `platform-tests/unit/fold-capture-excludes.test.ts` pins the spelling against
 * the same two literals.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { A2A_TRANSFER_INBOX_FOLDER } from "../a2a/files/transfer-inbox-folder.js";
import { writeFileAtomic } from "../infra/atomic-write.js";
import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import { INBOUND_MEDIA_RELATIVE_DIR, WEB_CHAT_UPLOADS_DIR } from "../sessions/inbound-media-dir.js";
import { SHARE_FOLDER, SHARE_INCOMING_FOLDER } from "../sharing/paths.js";
import { getFoldClient, isFoldConfigured } from "./fold-client.js";

/**
 * Default excludes for an attachment rooted at a workspace ROOT: the legacy
 * prompt captures, every share's incoming folder (private-repo/1p/plans/shared-documents/,
 * finding 27) and the A2A transfer inbox (sharing security code review
 * FB-A6). Both are another instance's bytes, landed for an agent to read and
 * judge, and crossed content everywhere else (hosting, serve, shares); an index
 * of them would hand those bytes to everyone who searches the workspace. The
 * share copies beside the incoming folders stay indexed: they are this
 * instance's own work.
 */
export const FOLD_WORKSPACE_ROOT_EXCLUDES: readonly string[] = [
  "captures/**",
  ".prompt-capture.json",
  `${SHARE_FOLDER}/*/${SHARE_INCOMING_FOLDER}/**`,
  `${A2A_TRANSFER_INBOX_FOLDER}/**`,
];

/**
 * What a ROOT attachment of a JAILED agent's own workspace also leaves out:
 * the folders its chats' files sit in (A4 review, note 4). Each chat sees only
 * its own through the jail's bridge (`agents/sandbox/chat-uploads.ts`); an index
 * of the workspace would hand every chat's files to whoever searches it, the
 * operator's agents included, past that rule. Visitors' uploads and the
 * operator's web uploads, which no visitor's chat may read; the file sets
 * paired instances sent are left out of every root attachment (above). An
 * agent's workspace attaches at `fold/` by default, which indexes none of
 * these; this is for a root attachment the operator chose. The names are
 * imported from leaves, so this module stays one.
 */
export const JAILED_WORKSPACE_ROOT_EXCLUDES: readonly string[] = [
  `${INBOUND_MEDIA_RELATIVE_DIR}/**`,
  `${WEB_CHAT_UPLOADS_DIR}/**`,
];

/**
 * The caller's excludes plus the defaults, each pattern once, order kept; for
 * a jailed agent's own workspace, its chats' folders as well.
 */
export function mergeWorkspaceRootExcludes(
  existing?: readonly string[] | null,
  options: { jailedAgentWorkspace?: boolean } = {},
): string[] {
  const merged = [...(existing ?? [])];
  const defaults = options.jailedAgentWorkspace
    ? [...FOLD_WORKSPACE_ROOT_EXCLUDES, ...JAILED_WORKSPACE_ROOT_EXCLUDES]
    : FOLD_WORKSPACE_ROOT_EXCLUDES;
  for (const pattern of defaults) {
    if (!merged.includes(pattern)) {
      merged.push(pattern);
    }
  }
  return merged;
}

/**
 * Does this exclude list still need the capture patterns?
 *
 * `undefined` counts as yes. Fold's ProjectResponse does not echo the patterns
 * back on every server version, so an attachment that has them can read as an
 * attachment that has nothing; the cost of that is one redundant PATCH, while
 * reading absence as "already done" would skip every project that needs it.
 */
export function workspaceRootExcludesMissing(existing?: readonly string[] | null): boolean {
  const current = existing ?? [];
  return FOLD_WORKSPACE_ROOT_EXCLUDES.some((pattern) => !current.includes(pattern));
}

// ---------------------------------------------------------------------------
// One-time migration for attachments that predate the default
// ---------------------------------------------------------------------------

/**
 * Bump to ship a fresh one-time pass to every instance on the next roll. 2:
 * the share incoming folders joined the defaults (finding 27), so attachments
 * the version-1 pass already patched are patched again. 3: the A2A transfer
 * inbox joined them (FB-A6), which also patches the jailed root attachments
 * made before the 2026-10-20 note, since the check reads the root list only.
 */
export const FOLD_CAPTURE_EXCLUDE_VERSION = 3;

const MARKER_FILENAME = "capture-exclude-db.json";

interface CaptureExcludeMarker {
  captureExcludeVersion: number;
  updatedAt: string;
  lastResult?: Record<string, unknown>;
}

/** Marker file, beside `update-db.json` and `heal-db.json` on the PVC. */
export function captureExcludeMarkerPath(mainWorkspace: string): string {
  return path.join(mainWorkspace, ".1p", MARKER_FILENAME);
}

function readMarker(mainWorkspace: string): CaptureExcludeMarker | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(captureExcludeMarkerPath(mainWorkspace), "utf-8")) as
      | CaptureExcludeMarker
      | undefined;
    return typeof parsed?.captureExcludeVersion === "number" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Written to a new file renamed over the marker (`writeFileAtomic`), never
 * through it: main's workspace is agent-writable, and a link planted at the
 * marker's name would have had the boot write over wherever it pointed,
 * 1p.json included.
 */
async function writeMarker(mainWorkspace: string, lastResult: Record<string, unknown>): Promise<void> {
  const marker: CaptureExcludeMarker = {
    captureExcludeVersion: FOLD_CAPTURE_EXCLUDE_VERSION,
    updatedAt: new Date().toISOString(),
    lastResult,
  };
  try {
    await writeFileAtomic(captureExcludeMarkerPath(mainWorkspace), `${JSON.stringify(marker, null, 2)}\n`);
  } catch {
    // An unwritable marker only means the next boot does the sweep again,
    // which is idempotent. It must never take the boot down.
  }
}

export interface FoldCaptureExcludeSweepResult {
  ran: boolean;
  reason?: string;
  /** Attachments whose exclude list was changed. */
  updated: number;
  /** Attachments that already carried the patterns. */
  unchanged: number;
  /** Bindings whose Fold project is gone (fold-heal's business, not ours). */
  missing: number;
  /** Attachments Fold could not answer for; these hold the marker back. */
  failed: number;
}

function isGone(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\(404\)|not[_ ]?found/i.test(message);
}

/**
 * Put the capture excludes on every workspace-ROOT attachment that predates
 * them. Once per instance; the marker is written only after a pass that could
 * actually talk to Fold, so a boot with Fold down retries on the next one.
 */
export async function runFoldCaptureExcludeSweep(params: {
  mainWorkspace: string;
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
}): Promise<FoldCaptureExcludeSweepResult> {
  const empty = { updated: 0, unchanged: 0, missing: 0, failed: 0 };
  const marker = readMarker(params.mainWorkspace);
  if (marker && marker.captureExcludeVersion >= FOLD_CAPTURE_EXCLUDE_VERSION) {
    return { ran: false, reason: "already_done", ...empty };
  }
  if (!isFoldConfigured()) {
    return { ran: false, reason: "fold_not_configured", ...empty };
  }
  const client = await getFoldClient();
  if (!client) {
    return { ran: false, reason: "fold_not_configured", ...empty };
  }

  // Workspace ROOT attachments only: a `foldSubdir` project indexes `fold/`,
  // where captures never land.
  const rows = getDb()
    .prepare(
      "SELECT id, name, foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != '' AND (foldSubdir IS NULL OR foldSubdir = '')",
    )
    .all() as Array<{ id: string; name: string; foldProjectId: string }>;

  const result: FoldCaptureExcludeSweepResult = { ran: true, ...empty };
  for (const row of rows) {
    try {
      const project = await client.getProject(row.foldProjectId);
      if (!workspaceRootExcludesMissing(project?.exclude)) {
        result.unchanged += 1;
        continue;
      }
      await client.updateProject(row.foldProjectId, {
        exclude: mergeWorkspaceRootExcludes(project?.exclude),
      });
      result.updated += 1;
      params.logger?.info?.(`[fold-captures] excluded captures from ${row.name} (${row.foldProjectId})`);
    } catch (err) {
      if (isGone(err)) {
        result.missing += 1;
        continue;
      }
      result.failed += 1;
      params.logger?.warn?.(
        `[fold-captures] could not exclude captures for ${row.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (result.failed === 0) {
    await writeMarker(params.mainWorkspace, {
      updated: result.updated,
      unchanged: result.unchanged,
      missing: result.missing,
    });
  }
  return result;
}
