/**
 * Tracks recent large / archive uploads per workspace so the prompt builder
 * can warn the agent, in the uncached tail, and point it at the `attachment`
 * skill the next time it builds a prompt for that workspace.
 *
 * Why a tracker and not a tool-result hint: uploads arrive via the
 * `workspace.files.upload` / `job.workspace.upload` runtime RPCs (the UI
 * drag-drop path). Those run in the runtime context and return their result
 * to the UI, not to the agent -- the agent only finds out a big file landed
 * when it next takes a turn. This module bridges the two halves: the upload
 * handler records the event; the `before_prompt_build` hook reads it.
 *
 * The two halves do not share a module scope. The recording sites and the
 * prompt hook still live in the plugin and reach this module through
 * `player-one/plugin-sdk/player-one-workspaces`, which the plugin loader evaluates in its
 * own graph, while the runtime's own callers import it directly; the plugin
 * additionally evaluates its hooks context separately. Held in module scope the
 * map would be one per graph, so an upload recorded on the RPC side would be
 * invisible to the hook that renders it and the feature would simply never
 * fire -- silently, because nothing here throws. So the state lives on
 * `resolveGlobalSingleton`, and `large-upload-tracker.plugin-graph-singleton.test.ts`
 * holds it there.
 *
 * This is the UX half of the attachment work -- help the agent and user
 * decide what to do with the file. The stability half (the search-index crawl
 * was made async/yielding so a many-file upload can no longer starve the
 * gateway event loop) lives in runtime/src/search/search-documents.ts. See
 * engram/inbox/large-attachment-event-loop-block.md.
 */

import * as path from "node:path";
import { isWithin } from "../canon/paths.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export interface LargeUploadItem {
  /** Workspace-relative path of the uploaded file. */
  path: string;
  /** Absolute local root of the workspace it landed in (for agent matching). */
  workspaceRoot: string;
  /** Size in bytes (approximate when derived from a base64 payload). */
  sizeBytes: number;
  /** True when the name looks like an archive that will unpack into many files. */
  isArchive: boolean;
  /** ms epoch when recorded. */
  recordedAt: number;
}

interface Store {
  /** Map<workspaceId, LargeUploadItem[]>. */
  map: Map<string, LargeUploadItem[]>;
}

const store = resolveGlobalSingleton<Store>(Symbol.for("player-one.workspaces.large-upload-tracker.state"), () => ({
  map: new Map<string, LargeUploadItem[]>(),
}));

/** Plain files are flagged at/above this size. Override via env. */
const DEFAULT_LARGE_BYTES = 25 * 1024 * 1024;
/**
 * Archives trigger at ANY size. A zip/tar is almost always a bundle the user
 * wants something done with (build a memory space, organise, process), so we
 * surface the attachment skill for most archive uploads and let the
 * skill decide whether to ask the user or, when the intent is obvious, just
 * get on with it.
 */
const ARCHIVE_FLOOR_BYTES = 0;
/** How long a recorded upload stays fresh enough to surface in the prompt. */
const TTL_MS = 30 * 60 * 1000;
/** Cap surfaced items so the prompt section can never bloat. */
const MAX_ITEMS = 5;

const ARCHIVE_EXTS = new Set([
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "tbz",
  "tbz2",
  "xz",
  "txz",
  "7z",
  "rar",
  "zst",
  "lz",
  "lzma",
  "cab",
  "iso",
]);

function largeBytesThreshold(): number {
  const raw = Number.parseInt(process.env.LARGE_UPLOAD_THRESHOLD_BYTES ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_LARGE_BYTES;
}

/** True when the filename's final extension marks it as an archive. */
export function isArchivePath(filePath: string): boolean {
  const base = filePath.toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot < 0) {
    return false;
  }
  return ARCHIVE_EXTS.has(base.slice(dot + 1));
}

/** Decoded byte length of a base64 string, computed without allocating a Buffer. */
export function base64ByteLength(b64: string): number {
  if (!b64) {
    return 0;
  }
  const len = b64.length;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function normalisePath(p: string): string {
  return path.resolve(p).replace(/[\\/]+$/, "");
}

/** Quick short-circuit so the prompt hook can skip work when nothing is pending. */
export function hasPendingLargeUploads(): boolean {
  return store.map.size > 0;
}

/**
 * Record an upload IF it crosses the size threshold for its kind (archives use
 * a lower floor). Returns true when recorded. Best-effort -- callers should
 * not let a tracker failure break the upload itself.
 */
export function maybeRecordUpload(params: {
  workspaceId: string;
  workspaceRoot: string;
  path: string;
  sizeBytes: number;
}): boolean {
  if (!params.workspaceId || !params.path || !params.workspaceRoot) {
    return false;
  }
  const archive = isArchivePath(params.path);
  const threshold = archive ? ARCHIVE_FLOOR_BYTES : largeBytesThreshold();
  if (params.sizeBytes < threshold) {
    return false;
  }

  const item: LargeUploadItem = {
    path: params.path,
    workspaceRoot: params.workspaceRoot,
    sizeBytes: params.sizeBytes,
    isArchive: archive,
    recordedAt: Date.now(),
  };
  const list = store.map.get(params.workspaceId) ?? [];
  // De-dupe by path (a re-upload replaces the earlier record), keep newest MAX_ITEMS.
  const next = [...list.filter((i) => i.path !== item.path), item].slice(-MAX_ITEMS);
  store.map.set(params.workspaceId, next);
  return true;
}

/**
 * Return fresh pending uploads whose workspace root relates to the given agent
 * working directory (equal, or one contains the other). Sweeps expired entries
 * as a side effect. Matching by path rather than by a workspaceId lookup keeps
 * the read side off the database and robust to id/path mapping.
 */
export function getPendingLargeUploadsForDir(agentDir: string | undefined): LargeUploadItem[] {
  if (!agentDir || store.map.size === 0) {
    return [];
  }
  const norm = normalisePath(agentDir);
  const cutoff = Date.now() - TTL_MS;
  const out: LargeUploadItem[] = [];

  for (const [workspaceId, list] of store.map) {
    const fresh = list.filter((i) => i.recordedAt >= cutoff);
    if (fresh.length !== list.length) {
      if (fresh.length === 0) {
        store.map.delete(workspaceId);
      } else {
        store.map.set(workspaceId, fresh);
      }
    }
    for (const item of fresh) {
      // Through the canon API, in both directions as before: the recorded
      // root came off the workspace record at upload time, the queried one is
      // the agent's current working directory. Raw, the prompt hook stopped
      // surfacing pending uploads once the two spelled the config home
      // differently.
      const root = normalisePath(item.workspaceRoot);
      if (isWithin(norm, root) || isWithin(root, norm)) {
        out.push(item);
      }
    }
  }

  out.sort((a, b) => b.recordedAt - a.recordedAt);
  return out.slice(0, MAX_ITEMS);
}

/** Drop all tracked uploads for a workspace (e.g. once the agent has dealt with them). */
export function clearLargeUploads(workspaceId: string): void {
  store.map.delete(workspaceId);
}

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) {
    return `${(n / 1024 ** 3).toFixed(1)}GB`;
  }
  if (n >= 1024 ** 2) {
    return `${Math.round(n / 1024 ** 2)}MB`;
  }
  if (n >= 1024) {
    return `${Math.round(n / 1024)}KB`;
  }
  return `${n}B`;
}

/**
 * Render the LARGE_ATTACHMENT prompt block, or "" when nothing is pending.
 * Kept short and stable for the TTL window so it does not churn the prompt
 * cache turn to turn. Mirrors the PENDING_FLOW_ASKS section shape.
 */
export function renderLargeUploadSection(items: LargeUploadItem[], opts?: { sandboxed?: boolean }): string {
  if (!items || items.length === 0) {
    return "";
  }
  // A sandboxed agent loads skills with its own tool and may not list this skill, so the steps that matter are said
  // here whichever way it goes (review of #344: a visitor's upload to a public agent lost them).
  const loader = opts?.sandboxed ? "sandbox_skills_load" : "skills_load";
  const lines: string[] = [
    "# UPLOADED_FILES",
    "",
    "Someone just uploaded the file(s) below. This is the start of a task, not",
    `noise. If the \`attachment\` skill is in your list, load it with \`${loader}\` and follow it. Either way:`,
    "size it up first (do NOT blindly unpack a big archive), then work out what",
    "they want -- build a memory space / knowledge base from it, organise it,",
    "process or analyse it, or just store it. If the intent isn't already obvious",
    "from the conversation, ask with a card (`ui_show`) before doing the work.",
    "",
  ];
  for (const item of items) {
    lines.push(`  - \`${item.path}\` (${formatBytes(item.sizeBytes)}${item.isArchive ? ", archive" : ""})`);
  }
  return lines.join("\n").trimEnd();
}
