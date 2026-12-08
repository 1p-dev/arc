// Getting an import staged and previewed for an agent: from conversation files
// (packed into a chat archive first) or from archive parts the Backups page
// exported, dropped into a workspace (by explicit paths or a folder). From
// staging on, both are the page's own import: the same staging, the same
// preview, the same review state, and the Restore tab shows them like any other.

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { listAgentIds } from "../../agents/agent-scope.js";
import { loadConfig } from "../../config/config.js";
import { withTimeout } from "../../infra/timeout.js";
import { descriptorPath, descriptorWalkAvailable } from "../../knowledge/memory-space-descriptor-walk.js";
import { listDirectoryEntries } from "../../knowledge/memory-space-directory-listing.js";
import { openSafeExistingAsync } from "../../knowledge/memory-space-safe-open.js";
import { withSafeExistingFileAsync } from "../../knowledge/memory-space-safe-read.js";
import { getProject, getProjectLink } from "../../projects/store.js";
import {
  requireWorkspaceFileAccess,
  workspaceAccessRefusal,
  type WorkspaceCallerContext,
} from "../../workspaces/access.js";
import { workspaceGet } from "../../workspaces/manager.js";
import {
  workspaceConversationSource,
  safeRelativePath,
  CONVERSATION_PATH_UNREADABLE,
  CONVERSATION_PATH_UNSAFE,
} from "../conversations/conversation-source.js";
import { packConversations, type ConversationPackResult } from "../conversations/pack-conversations.js";
import { parsePartFileName, type PreviewBlocker, type PullState } from "../full-contracts.js";
import {
  indexZipEntries,
  isAgeFile,
  MAX_BACKUP_PARTS,
  openStagedPartZip,
  readPartIdentity,
} from "../import-archive.js";
import { settledBackgroundWork, startPreview } from "../import-background.js";
import { discardImport } from "../import-discard.js";
import {
  checkImportFits,
  createImportRecord,
  incomingPartPath,
  listImportParts,
  stageReceivedPart,
} from "../import-staging.js";
import { backupMove } from "../move/consumer.js";
import { isPullAwaitingConfirmation } from "../move/readers.js";
import { MovePullError, type MovePuller } from "../move/target.js";
import { backupTempDir } from "../pack-chats.js";
import { getImport } from "../registry.js";
import type { AgentUnlockOutcome } from "./import-unlock-run.js";

/** How long a tool waits for a preview before it hands back the import to follow with backup_status. */
const PREVIEW_WAIT_MS = 60_000;

/** Maximum direct directory entries scanned in `import_archive { folder }`. */
export const MAX_ARCHIVE_FOLDER_SCAN_ENTRIES = MAX_BACKUP_PARTS * 4;

/** Maximum total bytes staged from a workspace in one `import_archive` call (16 GiB). */
export const MAX_ARCHIVE_STAGE_BYTES = 16 * 1024 * 1024 * 1024;

export type StagedImport = {
  importId: string;
  /** The import's status once staging (and the preview, when it ran in time) is done. */
  status: string;
  previewSettled: boolean;
  refusals: Array<{ part: string; code: string; message: string }>;
  /** Parts staged in order, by their `part.json` (or filename while locked). */
  stagedParts?: Array<{ partNumber: number; part: string }>;
  /** Part numbers still missing from this backup (empty when complete). */
  missingParts?: number[];
  /** True when the last part (carrying the master manifest) is not yet staged, so total partCount is still unknown. */
  partCountUnknown?: boolean;
};

export type ToolFailure = {
  ok: false;
  code: string;
  message: string;
  refusals?: Array<{ part: string; code: string; message: string }>;
};

/** An unlock to run on a staged import before its preview (`import-unlock-run.ts`); its outcome is reported as given. */
export type StageUnlock = (importId: string) => Promise<AgentUnlockOutcome>;

export type StageArchiveDeps = {
  resolveWorkspaceRoot?: (
    workspaceId: string,
    relativePath: string,
    caller: WorkspaceCallerContext,
  ) => Promise<{ ok: true; root: string } | ToolFailure>;
  checkFits?: (bytes: number) => Promise<{ ok: true } | { ok: false; detail: string }>;
  maxTotalBytes?: number;
  maxScanEntries?: number;
};

async function workspaceRoot(workspaceId: string): Promise<{ ok: true; root: string } | ToolFailure> {
  const workspace = await workspaceGet(workspaceId).catch(() => null);
  if (!workspace?.localPath) {
    return {
      ok: false,
      code: "workspace_not_found",
      message: `No workspace ${workspaceId} with files on this instance.`,
    };
  }
  return { ok: true, root: workspace.localPath };
}

/**
 * Enforces workspace read access (`requireWorkspaceFileAccess(..., "use")`),
 * failing closed whenever no caller identity/session is provided.
 */
async function defaultResolveArchiveWorkspaceRoot(
  workspaceId: string,
  relativePath: string,
  caller: WorkspaceCallerContext | undefined,
): Promise<{ ok: true; root: string } | ToolFailure> {
  const trimmedId = workspaceId.trim();
  if (!trimmedId) {
    return { ok: false, code: "workspace_not_found", message: "workspaceId is required." };
  }
  if (!caller || (!caller.agentId && !caller.sessionKey)) {
    return {
      ok: false,
      code: "workspace_inaccessible",
      message: "A caller context is required to read backup parts from a workspace.",
    };
  }
  try {
    const accessible = await requireWorkspaceFileAccess(trimmedId, undefined, relativePath || ".", caller, "use");
    if (!accessible.workspace.localPath) {
      return {
        ok: false,
        code: "workspace_not_found",
        message: `No workspace ${trimmedId} with files on this instance.`,
      };
    }
    return { ok: true, root: accessible.workspace.localPath };
  } catch (error) {
    const refusal = workspaceAccessRefusal(error);
    if (refusal) {
      return { ok: false, code: "workspace_inaccessible", message: refusal.message };
    }
    if (error instanceof Error && error.message === "invalid_workspace_path") {
      return {
        ok: false,
        code: "unsafe_path",
        message: "Every path must be a relative path inside the workspace.",
      };
    }
    const existing = await workspaceGet(trimmedId).catch(() => null);
    if (!existing) {
      return {
        ok: false,
        code: "workspace_not_found",
        message: `No workspace ${trimmedId} with files on this instance.`,
      };
    }
    return {
      ok: false,
      code: "workspace_inaccessible",
      message: error instanceof Error ? error.message : "That workspace is not accessible to this agent.",
    };
  }
}

async function previewWhenStaged(importId: string): Promise<{ status: string; previewSettled: boolean }> {
  const staged = getImport(importId);
  if (staged?.status !== "staged") {
    return { status: staged?.status ?? "missing", previewSettled: false };
  }
  // Preview always runs without ownTraces so the cached preview stays strict
  // for the Backups page; agent plan and apply enforce live checkFresh with ownTraces.
  startPreview(importId);
  let previewSettled = true;
  try {
    await withTimeout(() => settledBackgroundWork(importId), { timeoutMs: PREVIEW_WAIT_MS, label: "import preview" });
  } catch {
    previewSettled = false;
  }
  return { status: getImport(importId)?.status ?? "missing", previewSettled };
}

function exportIdForPack(): string {
  return `conv${randomUUID().replaceAll("-", "").slice(0, 24)}`;
}

function packDeps() {
  const agents = new Set(listAgentIds(loadConfig()));
  const project = (id: string) => {
    try {
      return getProject(id);
    } catch {
      return null;
    }
  };
  return {
    now: () => Date.now(),
    newId: () => randomUUID(),
    agentExists: (agentId: string) => agents.has(agentId),
    projectExists: (projectId: string) => project(projectId) !== null,
    agentInProject: (agentId: string, projectId: string) => {
      try {
        return getProjectLink(projectId, "agent", agentId) !== null;
      } catch {
        return false;
      }
    },
    defaultWorkspaceId: async (projectId: string) => project(projectId)?.defaultWorkspaceId ?? null,
  };
}

/** Pack the conversation files in a workspace folder, stage the archive and preview it. */
export async function stageConversations(params: {
  workspaceId: string;
  folder: string;
  actor: string;
  sessionKey?: string;
  platformVersion: string;
}): Promise<{ ok: true; pack: Omit<ConversationPackResult, "parts">; staged: StagedImport | null } | ToolFailure> {
  const located = await workspaceRoot(params.workspaceId);
  if (!located.ok) {
    return located;
  }
  const folder =
    params.folder.trim() === "" || params.folder.trim() === "/" ? "" : safeRelativePath(params.folder.trim());
  if (folder === null) {
    return { ok: false, code: "unsafe_path", message: "folder must be a relative path inside the workspace." };
  }
  const outDir = mkdtempSync(join(backupTempDir(), "conversations-"));
  try {
    let result: ConversationPackResult;
    try {
      result = await packConversations({
        source: workspaceConversationSource(located.root, folder),
        outDir,
        exportId: exportIdForPack(),
        actor: params.actor,
        platformVersion: params.platformVersion,
        deps: packDeps(),
      });
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "";
      return code === CONVERSATION_PATH_UNSAFE
        ? { ok: false, code: "unsafe_path", message: "That folder is a link or not a folder inside the workspace." }
        : { ok: false, code: "unreadable", message: "The folder could not be read." };
    }
    const { parts, ...pack } = result;
    if (pack.packed.length === 0) {
      return { ok: true, pack, staged: null };
    }
    const record = createImportRecord(params.actor, undefined, { startedBySessionKey: params.sessionKey });
    const refusals: StagedImport["refusals"] = [];
    for (const part of parts) {
      const staged = await stageReceivedPart(record.id, part.path, part.filename);
      if (!staged.ok) {
        refusals.push({ part: part.filename, code: staged.code, message: staged.message });
      }
    }
    const preview = await previewWhenStaged(record.id);
    return { ok: true, pack, staged: { importId: record.id, refusals, ...preview } };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

function isArchivePartFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".zip") || lower.endsWith(".zip.age");
}

/**
 * Lists direct `*.zip` and `*.zip.age` entries (files and symlinks, never
 * recursing into subfolders) inside `folder` of `workspaceRoot`, pinning the
 * directory via `openSafeExistingAsync` (`O_DIRECTORY | O_NOFOLLOW`) on Linux.
 */
async function listArchiveFolderCandidates(
  root: string,
  folder: string,
  maxScanEntries: number,
): Promise<{ ok: true; relativePaths: string[] } | ToolFailure> {
  const folderPath = folder ? join(root, folder) : root;
  let opened: Awaited<ReturnType<typeof openSafeExistingAsync>>;
  try {
    opened = await openSafeExistingAsync(
      root,
      folderPath,
      "directory",
      CONVERSATION_PATH_UNSAFE,
      CONVERSATION_PATH_UNREADABLE,
    );
  } catch (cause) {
    const code = cause instanceof Error ? cause.message : "";
    return code === CONVERSATION_PATH_UNSAFE
      ? { ok: false, code: "unsafe_path", message: "That folder is a link or not a folder inside the workspace." }
      : { ok: false, code: "unreadable", message: "The folder could not be read." };
  }
  if (!opened) {
    return { ok: false, code: "not_found", message: "No such folder in that workspace." };
  }
  try {
    const scanPath = descriptorWalkAvailable() ? descriptorPath(opened.handle.fd) : folderPath;
    const names: string[] = [];
    let scanned = 0;
    for await (const entry of listDirectoryEntries(scanPath, CONVERSATION_PATH_UNREADABLE)) {
      scanned += 1;
      if (scanned > maxScanEntries) {
        return {
          ok: false,
          code: "too_many_files",
          message: `Folder has more than ${maxScanEntries} entries; move only the backup parts into a dedicated folder.`,
        };
      }
      if (entry.isDirectory()) {
        continue;
      }
      if ((entry.isFile() || entry.isSymbolicLink()) && isArchivePartFileName(entry.name)) {
        names.push(entry.name);
      }
    }
    names.sort();
    return {
      ok: true,
      relativePaths: names.map((name) => (folder ? `${folder}/${name}` : name)),
    };
  } catch {
    return { ok: false, code: "unreadable", message: "The folder could not be read." };
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

type CopiedPart = {
  relPath: string;
  name: string;
  tempPath: string;
  encrypted: boolean;
};

type PartIdentity = {
  exportId: string;
  partNumber: number;
  hasManifest: boolean;
};

async function readZipPartIdentity(tempPath: string, importId: string): Promise<PartIdentity | null> {
  let zip: Awaited<ReturnType<typeof openStagedPartZip>>;
  try {
    zip = await openStagedPartZip(tempPath, importId);
  } catch {
    return null;
  }
  try {
    const { header, manifest } = await readPartIdentity(zip, await indexZipEntries(zip));
    if (header) {
      return { exportId: header.exportId, partNumber: header.partNumber, hasManifest: Boolean(manifest) };
    }
    return null;
  } catch {
    return null;
  } finally {
    zip.close();
  }
}

function choosePrimaryExportId(entries: Array<{ relPath: string; identity: PartIdentity }>): string | null {
  if (entries.length === 0) {
    return null;
  }
  const byExport = new Map<string, { parts: Set<number>; hasManifest: boolean; firstPath: string }>();
  for (const entry of entries) {
    const existing = byExport.get(entry.identity.exportId);
    if (!existing) {
      byExport.set(entry.identity.exportId, {
        parts: new Set([entry.identity.partNumber]),
        hasManifest: entry.identity.hasManifest,
        firstPath: entry.relPath,
      });
    } else {
      existing.parts.add(entry.identity.partNumber);
      if (entry.identity.hasManifest) {
        existing.hasManifest = true;
      }
      if (entry.relPath < existing.firstPath) {
        existing.firstPath = entry.relPath;
      }
    }
  }
  const sorted = [...byExport.entries()].toSorted(([, a], [, b]) => {
    if (b.parts.size !== a.parts.size) {
      return b.parts.size - a.parts.size;
    }
    if (a.hasManifest !== b.hasManifest) {
      return a.hasManifest ? -1 : 1;
    }
    return a.firstPath.localeCompare(b.firstPath);
  });
  return sorted[0]?.[0] ?? null;
}

function computeMissingParts(
  importId: string,
  stagedPartNumbers: ReadonlySet<number>,
): { missingParts: number[]; partCountUnknown: boolean } {
  const rec = getImport(importId);
  if (rec?.partCount != null) {
    const missing = listImportParts(importId)
      .filter((part) => part.state === "waiting")
      .map((part) => part.partNumber);
    return { missingParts: missing, partCountUnknown: false };
  }
  if (stagedPartNumbers.size === 0) {
    return { missingParts: [], partCountUnknown: true };
  }
  const maxPart = Math.max(...stagedPartNumbers);
  const missing: number[] = [];
  for (let n = 1; n <= maxPart; n += 1) {
    if (!stagedPartNumbers.has(n)) {
      missing.push(n);
    }
  }
  return { missingParts: missing, partCountUnknown: true };
}

const STREAM_BUDGET_EXCEEDED = "archive_stage_budget_exceeded";

/**
 * Copies a safe file into `.incoming/` with mode `0o600`, enforcing the
 * remaining byte budget both on `opened.stats.size` and on streamed bytes.
 */
async function copySafeFileWithBudget(params: {
  root: string;
  relPath: string;
  target: string;
  remainingBytes: number;
}): Promise<
  { ok: true; bytesCopied: number } | { ok: false; code: "unsafe_path" | "missing" | "unreadable" | "too_large" }
> {
  let bytesCopied = 0;
  try {
    const copied = await withSafeExistingFileAsync(
      params.root,
      join(params.root, params.relPath),
      CONVERSATION_PATH_UNSAFE,
      CONVERSATION_PATH_UNREADABLE,
      async (opened) => {
        if (opened.stats.size > params.remainingBytes) {
          throw new Error(STREAM_BUDGET_EXCEEDED);
        }
        const out = await open(params.target, "wx", 0o600);
        const limiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            bytesCopied += chunk.length;
            if (bytesCopied > params.remainingBytes) {
              callback(new Error(STREAM_BUDGET_EXCEEDED));
              return;
            }
            callback(null, chunk);
          },
        });
        try {
          await pipeline(opened.handle.createReadStream({ autoClose: false }), limiter, out.createWriteStream());
        } finally {
          await out.close().catch(() => undefined);
        }
        return true;
      },
    );
    if (!copied) {
      rmSync(params.target, { force: true });
      return { ok: false, code: "missing" };
    }
    return { ok: true, bytesCopied };
  } catch (cause) {
    rmSync(params.target, { force: true });
    const message = cause instanceof Error ? cause.message : "";
    if (message === STREAM_BUDGET_EXCEEDED) {
      return { ok: false, code: "too_large" };
    }
    if (message === CONVERSATION_PATH_UNSAFE) {
      return { ok: false, code: "unsafe_path" };
    }
    return { ok: false, code: "unreadable" };
  }
}

/**
 * Stage archive parts from a workspace, either by explicit relative `paths` or
 * from a workspace `folder` (non-recursive `*.zip` / `*.zip.age`).
 *
 * Enforces workspace read access (`requireWorkspaceFileAccess(..., "use")`),
 * link-safe reading (`withSafeExistingFileAsync` / `openSafeExistingAsync`),
 * pre-copy total-byte capping + storage admission, and `part.json` ordering
 * with explicit reporting of missing, duplicate, and foreign parts.
 */
export async function stageArchive(
  params: {
    workspaceId: string;
    paths?: string[];
    folder?: string;
    actor: string;
    sessionKey?: string;
    workspaceCaller?: WorkspaceCallerContext;
    /** Unlocks the staged parts before the preview, when the user gave the code. */
    unlock?: StageUnlock;
  },
  deps: StageArchiveDeps = {},
): Promise<{ ok: true; staged: StagedImport; unlock?: AgentUnlockOutcome } | ToolFailure> {
  const hasPaths = params.paths !== undefined;
  const hasFolder = params.folder !== undefined;
  if (hasPaths === hasFolder) {
    return {
      ok: false,
      code: "invalid_arguments",
      message: "Provide either paths or folder, not both.",
    };
  }

  const resolveRoot =
    deps.resolveWorkspaceRoot ??
    ((workspaceId: string, relPath: string, caller: WorkspaceCallerContext) =>
      defaultResolveArchiveWorkspaceRoot(workspaceId, relPath, caller));
  const checkFits = deps.checkFits ?? checkImportFits;
  const maxTotalBytes = deps.maxTotalBytes ?? MAX_ARCHIVE_STAGE_BYTES;
  const maxScanEntries = deps.maxScanEntries ?? MAX_ARCHIVE_FOLDER_SCAN_ENTRIES;

  if (
    !deps.resolveWorkspaceRoot &&
    (!params.workspaceCaller || (!params.workspaceCaller.agentId && !params.workspaceCaller.sessionKey))
  ) {
    return {
      ok: false,
      code: "workspace_inaccessible",
      message: "A caller context is required to read backup parts from a workspace.",
    };
  }
  const caller = params.workspaceCaller ?? {};

  let root: string;
  let candidatePaths: string[];
  if (hasFolder) {
    const rawFolder = (params.folder ?? "").trim();
    const safeFolder = rawFolder === "" || rawFolder === "/" ? "" : safeRelativePath(rawFolder);
    if (safeFolder === null) {
      return { ok: false, code: "unsafe_path", message: "folder must be a relative path inside the workspace." };
    }
    const located = await resolveRoot(params.workspaceId, safeFolder || ".", caller);
    if (!located.ok) {
      return located;
    }
    root = located.root;
    const listed = await listArchiveFolderCandidates(root, safeFolder, maxScanEntries);
    if (!listed.ok) {
      return listed;
    }
    candidatePaths = listed.relativePaths;
    if (candidatePaths.length === 0) {
      return {
        ok: false,
        code: "no_parts",
        message: "No backup parts (*.zip or *.zip.age) found in that folder.",
      };
    }
  } else {
    const rawPaths = params.paths ?? [];
    const safePaths = rawPaths.map((p) => safeRelativePath(p.trim()));
    if (safePaths.length === 0 || safePaths.some((p) => p === null)) {
      return { ok: false, code: "unsafe_path", message: "Every path must be a relative path inside the workspace." };
    }
    if (safePaths.length > maxScanEntries) {
      return {
        ok: false,
        code: "too_many_files",
        message: `At most ${maxScanEntries} paths may be staged in one call.`,
      };
    }
    candidatePaths = safePaths as string[];
    let resolvedRoot: string | null = null;
    for (const relPath of candidatePaths) {
      const located = await resolveRoot(params.workspaceId, relPath, caller);
      if (!located.ok) {
        return located;
      }
      resolvedRoot = located.root;
    }
    root = resolvedRoot!;
  }

  // Pass 1: link-safe stat to reject symlinks and measure total bytes BEFORE copying anything.
  const refusals: StagedImport["refusals"] = [];
  const readable: Array<{ relPath: string; size: number }> = [];
  let totalBytes = 0;
  for (const relPath of candidatePaths) {
    try {
      const size = await withSafeExistingFileAsync(
        root,
        join(root, relPath),
        CONVERSATION_PATH_UNSAFE,
        CONVERSATION_PATH_UNREADABLE,
        async (opened) => opened.stats.size,
      );
      if (size === null) {
        refusals.push({ part: relPath, code: "missing", message: "no such file" });
        continue;
      }
      totalBytes += size;
      readable.push({ relPath, size });
    } catch (cause) {
      const unsafe = cause instanceof Error && cause.message === CONVERSATION_PATH_UNSAFE;
      refusals.push({
        part: relPath,
        code: unsafe ? "unsafe_path" : "unreadable",
        message: unsafe ? "a link or not a regular file" : "could not be read",
      });
    }
  }

  if (readable.length === 0) {
    const hasUnsafe = refusals.some((r) => r.code === "unsafe_path");
    return {
      ok: false,
      code: hasUnsafe ? "unsafe_path" : "no_parts",
      message: hasUnsafe
        ? "No safe regular backup parts could be read (every candidate was a link or unsafe path)."
        : "No readable backup parts found.",
      refusals,
    };
  }
  if (totalBytes > maxTotalBytes) {
    return {
      ok: false,
      code: "too_large",
      message: `Backup parts total ${totalBytes} bytes, exceeding the ${maxTotalBytes}-byte staging cap.`,
    };
  }
  const fits = await checkFits(totalBytes);
  if (!fits.ok) {
    return { ok: false, code: "wont_fit", message: fits.detail };
  }

  // Pass 2: create the import and copy every readable file into `.incoming/` (0600) within budget.
  const record = createImportRecord(
    params.actor,
    undefined,
    params.sessionKey ? { startedBySessionKey: params.sessionKey } : undefined,
  );
  const copied: CopiedPart[] = [];
  let bytesCopiedTotal = 0;
  const cleanupTempCopies = (): void => {
    for (const item of copied) {
      rmSync(item.tempPath, { force: true });
    }
  };

  for (const entry of readable) {
    const target = incomingPartPath(record.id, `agent-${randomUUID()}`);
    mkdirSync(join(target, ".."), { recursive: true });
    const copyResult = await copySafeFileWithBudget({
      root,
      relPath: entry.relPath,
      target,
      remainingBytes: Math.max(0, maxTotalBytes - bytesCopiedTotal),
    });
    if (!copyResult.ok) {
      if (copyResult.code === "too_large") {
        cleanupTempCopies();
        await discardImport({
          importId: record.id,
          actor: params.actor,
          ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        }).catch(() => undefined);
        return {
          ok: false,
          code: "too_large",
          message: `Backup parts exceeded the ${maxTotalBytes}-byte staging cap while copying.`,
        };
      }
      refusals.push({
        part: entry.relPath,
        code: copyResult.code,
        message:
          copyResult.code === "unsafe_path"
            ? "a link or not a regular file"
            : copyResult.code === "missing"
              ? "no such file"
              : "could not be read",
      });
      continue;
    }
    bytesCopiedTotal += copyResult.bytesCopied;
    const encrypted = await isAgeFile(target);
    copied.push({ relPath: entry.relPath, name: basename(entry.relPath), tempPath: target, encrypted });
  }

  // Pass 3: identify by `part.json` (or filename while locked), order by partNumber,
  // detect duplicates explicitly (never silently overwrite), and stage through `stageReceivedPart`.
  const stagedParts: Array<{ partNumber: number; part: string }> = [];
  const seenParts = new Map<number, string>();
  let stagedCount = 0;
  let unlockOutcome: AgentUnlockOutcome | undefined;

  const stageUnique = async (item: CopiedPart, knownPartNumber?: number): Promise<boolean> => {
    if (knownPartNumber !== undefined && seenParts.has(knownPartNumber)) {
      rmSync(item.tempPath, { force: true });
      refusals.push({
        part: item.relPath,
        code: "duplicate_part",
        message: `duplicate of part ${knownPartNumber} (already staged from ${seenParts.get(knownPartNumber)})`,
      });
      return false;
    }
    const staged = await stageReceivedPart(record.id, item.tempPath, item.name);
    if (!staged.ok) {
      refusals.push({ part: item.relPath, code: staged.code, message: staged.message });
      return false;
    }
    stagedCount += 1;
    if (staged.kind === "part") {
      seenParts.set(staged.partNumber, item.relPath);
      stagedParts.push({ partNumber: staged.partNumber, part: item.relPath });
    }
    return true;
  };

  const plainCandidates = copied.filter((item) => !item.encrypted);
  const encryptedCandidates = copied.filter((item) => item.encrypted);

  // Inspect plain zips via their `part.json` before staging so order and primary exportId come from `part.json`.
  const identifiedPlain: Array<{ item: CopiedPart; identity: PartIdentity }> = [];
  const unidentifiedPlain: CopiedPart[] = [];
  for (const item of plainCandidates) {
    const identity = await readZipPartIdentity(item.tempPath, record.id);
    if (identity) {
      identifiedPlain.push({ item, identity });
    } else {
      unidentifiedPlain.push(item);
    }
  }

  if (identifiedPlain.length > 0) {
    const primaryExportId = choosePrimaryExportId(
      identifiedPlain.map(({ item, identity }) => ({ relPath: item.relPath, identity })),
    );
    const primary = identifiedPlain
      .filter((entry) => entry.identity.exportId === primaryExportId)
      .toSorted((a, b) =>
        a.identity.partNumber !== b.identity.partNumber
          ? a.identity.partNumber - b.identity.partNumber
          : a.item.relPath.localeCompare(b.item.relPath),
      );
    const foreign = identifiedPlain.filter((entry) => entry.identity.exportId !== primaryExportId);

    for (const entry of primary) {
      await stageUnique(entry.item, entry.identity.partNumber);
    }
    for (const entry of foreign) {
      await stageUnique(entry.item);
    }
    for (const item of [...unidentifiedPlain, ...encryptedCandidates]) {
      await stageUnique(item);
    }
  } else if (encryptedCandidates.length > 0) {
    // Encrypted backup: identify by filename first to pick a seed part, unlock if given,
    // then inspect remaining parts via decrypted `part.json`.
    const byName = encryptedCandidates.map((item) => {
      const parsed = parsePartFileName(item.name);
      return {
        item,
        identity: parsed?.encrypted
          ? { exportId: parsed.exportId, partNumber: parsed.partNumber, hasManifest: false }
          : null,
      };
    });
    const namedEntries = byName.filter(
      (entry): entry is { item: CopiedPart; identity: PartIdentity } => entry.identity !== null,
    );
    const primaryExportId = choosePrimaryExportId(
      namedEntries.map(({ item, identity }) => ({ relPath: item.relPath, identity })),
    );
    const orderedSeed = namedEntries
      .filter((entry) => entry.identity.exportId === primaryExportId)
      .toSorted((a, b) =>
        a.identity.partNumber !== b.identity.partNumber
          ? a.identity.partNumber - b.identity.partNumber
          : a.item.relPath.localeCompare(b.item.relPath),
      );

    if (params.unlock && orderedSeed.length > 0) {
      const [first, ...restSeed] = orderedSeed;
      const stagedFirst = await stageUnique(first.item, first.identity.partNumber);
      if (stagedFirst) {
        unlockOutcome = await params.unlock(record.id);
      }
      const remainingEncrypted = [
        ...restSeed.map((e) => e.item),
        ...namedEntries.filter((e) => e.identity.exportId !== primaryExportId).map((e) => e.item),
        ...byName.filter((e) => e.identity === null).map((e) => e.item),
      ];
      if (unlockOutcome?.ok) {
        // Now unlocked: inspect every remaining encrypted part's decrypted `part.json`!
        const decrypted: Array<{ item: CopiedPart; identity: PartIdentity }> = [];
        const unreadableOrForeign: CopiedPart[] = [];
        for (const item of remainingEncrypted) {
          const identity = await readZipPartIdentity(item.tempPath, record.id);
          if (identity) {
            decrypted.push({ item, identity });
          } else {
            unreadableOrForeign.push(item);
          }
        }
        const primaryAfterUnlock = decrypted
          .filter((entry) => entry.identity.exportId === primaryExportId)
          .toSorted((a, b) =>
            a.identity.partNumber !== b.identity.partNumber
              ? a.identity.partNumber - b.identity.partNumber
              : a.item.relPath.localeCompare(b.item.relPath),
          );
        const foreignAfterUnlock = decrypted.filter((entry) => entry.identity.exportId !== primaryExportId);
        for (const entry of primaryAfterUnlock) {
          await stageUnique(entry.item, entry.identity.partNumber);
        }
        for (const entry of foreignAfterUnlock) {
          await stageUnique(entry.item);
        }
        for (const item of unreadableOrForeign) {
          await stageUnique(item);
        }
      } else {
        for (const entry of restSeed) {
          await stageUnique(entry.item, entry.identity.partNumber);
        }
        for (const entry of namedEntries.filter((e) => e.identity.exportId !== primaryExportId)) {
          await stageUnique(entry.item);
        }
        for (const entry of byName.filter((e) => e.identity === null)) {
          await stageUnique(entry.item);
        }
      }
    } else {
      for (const entry of orderedSeed) {
        await stageUnique(entry.item, entry.identity.partNumber);
      }
      for (const entry of namedEntries.filter((e) => e.identity.exportId !== primaryExportId)) {
        await stageUnique(entry.item);
      }
      for (const entry of byName.filter((e) => e.identity === null)) {
        await stageUnique(entry.item);
      }
    }
    for (const item of unidentifiedPlain) {
      await stageUnique(item);
    }
  } else {
    for (const item of unidentifiedPlain) {
      await stageUnique(item);
    }
  }

  if (stagedCount === 0) {
    await discardImport({
      importId: record.id,
      actor: params.actor,
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    }).catch(() => undefined);
    return {
      ok: false,
      code: "no_parts",
      message: "No valid backup parts could be staged.",
      refusals,
    };
  }

  if (params.unlock && !unlockOutcome) {
    unlockOutcome = await params.unlock(record.id);
  }

  stagedParts.sort((a, b) => a.partNumber - b.partNumber);
  const { missingParts, partCountUnknown } = computeMissingParts(record.id, new Set(seenParts.keys()));
  const preview = await previewWhenStaged(record.id);

  return {
    ok: true,
    staged: {
      importId: record.id,
      refusals,
      stagedParts,
      missingParts,
      ...(partCountUnknown ? { partCountUnknown: true } : {}),
      ...preview,
    },
    ...(unlockOutcome ? { unlock: unlockOutcome } : {}),
  };
}

export type UnlockStagedResult = {
  unlock: AgentUnlockOutcome;
  staged?: StagedImport;
  pullConfirmed?: { importId: string; pullState: PullState };
  pullConfirmFailure?: {
    code: string;
    message: string;
    blockers?: PreviewBlocker[];
    discarded: boolean;
  };
};

export type UnlockStagedDeps = {
  isPullWaiting?: (importId: string) => boolean;
  puller?: Pick<MovePuller, "confirm" | "status">;
  discard?: typeof discardImport;
};

/**
 * Unlocks an import already staged (an encrypted archive staged without its
 * code, or one whose code a restart forgot) or a claimed pull awaiting
 * confirmation. For a waiting pull, confirms it with `allowMerge: true` (and
 * cleans up via `discardImport` on a hard refusal); otherwise previews it.
 */
export async function unlockStaged(
  importId: string,
  unlock: StageUnlock,
  options: { actor?: string; sessionKey?: string } = {},
  deps: UnlockStagedDeps = {},
): Promise<UnlockStagedResult> {
  const outcome = await unlock(importId);
  if (!outcome.ok) {
    return { unlock: outcome };
  }
  const isWaitingPull = (deps.isPullWaiting ?? isPullAwaitingConfirmation)(importId);
  if (isWaitingPull) {
    const puller = deps.puller ?? backupMove().puller;
    const discard = deps.discard ?? discardImport;
    try {
      await puller.confirm(importId, { allowMerge: true });
      return {
        unlock: outcome,
        pullConfirmed: {
          importId,
          pullState: puller.status(importId)?.state ?? "waitingForParts",
        },
      };
    } catch (error) {
      await discard({
        importId,
        actor: options.actor ?? "agent:main",
        ...(options.sessionKey ? { sessionKey: options.sessionKey } : {}),
      }).catch(() => undefined);
      if (error instanceof MovePullError) {
        return {
          unlock: outcome,
          pullConfirmFailure: {
            code: error.code,
            message: error.message,
            blockers: error.blockers,
            discarded: true,
          },
        };
      }
      return {
        unlock: outcome,
        pullConfirmFailure: {
          code: "pull_failed",
          message: "The backup pull could not be confirmed and was discarded.",
          discarded: true,
        },
      };
    }
  }
  const preview = await previewWhenStaged(importId);
  return { unlock: outcome, staged: { importId, refusals: [], ...preview } };
}
