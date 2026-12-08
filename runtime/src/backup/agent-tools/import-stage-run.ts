// Getting an import staged and previewed for an agent: from conversation files
// (packed into a chat archive first) or from archive parts the Backups page
// exported, dropped into a workspace. From staging on, both are the page's own
// import: the same staging, the same preview, the same review state, and the
// Restore tab shows them like any other.

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { listAgentIds } from "../../agents/agent-scope.js";
import { loadConfig } from "../../config/config.js";
import { withTimeout } from "../../infra/timeout.js";
import { withSafeExistingFileAsync } from "../../knowledge/memory-space-safe-read.js";
import { getProject, getProjectLink } from "../../projects/store.js";
import { workspaceGet } from "../../workspaces/manager.js";
import {
  workspaceConversationSource,
  safeRelativePath,
  CONVERSATION_PATH_UNREADABLE,
  CONVERSATION_PATH_UNSAFE,
} from "../conversations/conversation-source.js";
import { packConversations, type ConversationPackResult } from "../conversations/pack-conversations.js";
import { settledBackgroundWork, startPreview } from "../import-background.js";
import { createImportRecord, incomingPartPath, stageReceivedPart } from "../import-staging.js";
import { backupTempDir } from "../pack-chats.js";
import { getImport } from "../registry.js";
import { agentOwnTraces } from "./import-plan-run.js";
import type { AgentUnlockOutcome } from "./import-unlock-run.js";

/** How long a tool waits for a preview before it hands back the import to follow with backup_status. */
const PREVIEW_WAIT_MS = 60_000;

export type StagedImport = {
  importId: string;
  /** The import's status once staging (and the preview, when it ran in time) is done. */
  status: string;
  previewSettled: boolean;
  refusals: Array<{ part: string; code: string; message: string }>;
};

export type ToolFailure = { ok: false; code: string; message: string };

/** An unlock to run on a staged import before its preview (`import-unlock-run.ts`); its outcome is reported as given. */
export type StageUnlock = (importId: string) => Promise<AgentUnlockOutcome>;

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

async function previewWhenStaged(
  importId: string,
  sessionKey?: string,
): Promise<{ status: string; previewSettled: boolean }> {
  const staged = getImport(importId);
  if (staged?.status !== "staged") {
    return { status: staged?.status ?? "missing", previewSettled: false };
  }
  const ownTraces = agentOwnTraces(importId, sessionKey);
  startPreview(importId, ownTraces ? { ownTraces } : {});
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
    const record = createImportRecord(params.actor);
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

/**
 * Stage archive parts from a workspace, as the Restore tab's drop zone does:
 * every part copied in through the link-safe reader, then identified by its
 * own `part.json`, whatever its file is called.
 */
export async function stageArchive(params: {
  workspaceId: string;
  paths: string[];
  actor: string;
  /** Calling chat's session key (from trusted tool context, never from params), for fresh-Arc preview. */
  sessionKey?: string;
  /** Unlocks the staged parts before the preview, when the user gave the code. */
  unlock?: StageUnlock;
}): Promise<{ ok: true; staged: StagedImport; unlock?: AgentUnlockOutcome } | ToolFailure> {
  const located = await workspaceRoot(params.workspaceId);
  if (!located.ok) {
    return located;
  }
  const relative = params.paths.map((path) => safeRelativePath(path.trim()));
  if (relative.length === 0 || relative.some((path) => path === null)) {
    return { ok: false, code: "unsafe_path", message: "Every path must be a relative path inside the workspace." };
  }
  const record = createImportRecord(params.actor);
  const refusals: StagedImport["refusals"] = [];
  for (const path of relative as string[]) {
    const name = basename(path);
    const target = incomingPartPath(record.id, `agent-${randomUUID()}`);
    mkdirSync(join(target, ".."), { recursive: true });
    let copied: boolean | null;
    try {
      copied = await withSafeExistingFileAsync(
        located.root,
        join(located.root, path),
        CONVERSATION_PATH_UNSAFE,
        CONVERSATION_PATH_UNREADABLE,
        async (opened) => {
          const out = await open(target, "wx", 0o600);
          try {
            await pipeline(opened.handle.createReadStream({ autoClose: false }), out.createWriteStream());
          } finally {
            await out.close().catch(() => undefined);
          }
          return true;
        },
      );
    } catch (cause) {
      const unsafe = cause instanceof Error && cause.message === CONVERSATION_PATH_UNSAFE;
      refusals.push({
        part: path,
        code: unsafe ? "unsafe_path" : "unreadable",
        message: unsafe ? "a link or not a regular file" : "could not be read",
      });
      continue;
    }
    if (!copied) {
      refusals.push({ part: path, code: "missing", message: "no such file" });
      continue;
    }
    const staged = await stageReceivedPart(record.id, target, name);
    if (!staged.ok) {
      refusals.push({ part: path, code: staged.code, message: staged.message });
    }
  }
  const unlock = params.unlock ? await params.unlock(record.id) : undefined;
  const preview = await previewWhenStaged(record.id, params.sessionKey);
  return { ok: true, staged: { importId: record.id, refusals, ...preview }, ...(unlock ? { unlock } : {}) };
}

/**
 * Unlocks an import already staged (an encrypted archive staged without its
 * code, or one whose code a restart forgot) and, once unlocked, previews it.
 */
export async function unlockStaged(
  importId: string,
  unlock: StageUnlock,
  sessionKey?: string,
): Promise<{ unlock: AgentUnlockOutcome; staged?: StagedImport }> {
  const outcome = await unlock(importId);
  if (!outcome.ok) {
    return { unlock: outcome };
  }
  const preview = await previewWhenStaged(importId, sessionKey);
  return { unlock: outcome, staged: { importId, refusals: [], ...preview } };
}
