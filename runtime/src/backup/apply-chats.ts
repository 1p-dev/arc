// The chat applier: put a conversation back on this instance.
//
// Everything that makes a chat real is done by the sessions domain's restore
// seam (`sessions/session-restore.ts`), which owns the order the three stores
// have to be written in. This file is the archive half: read the bundle, map
// the agent, Project and workspaces through the reviewed import plan, put the
// uploads back where the transcript expects them, and register the undo that
// removes the chat again if a later entity in the same import fails.
//
// Collisions default to keep, as everywhere else in the workbench. Overwrite
// is REFUSED for chats in v1, and the refusal is the point: replacing a live
// chat means pointing its key at a different conversation, which is the
// "reset stub" damage shape the chat-history recovery rules exist for. Making
// it reversible needs a Trash record, and Trash refuses to record a tree it
// has not proven against the live runtime (`trash_chat_tree_probe_unavailable`).
// That proof comes from the gateway's session-group loader, and importing that
// hub here would drag it into the plugin loader's second evaluation of this
// domain. Until a trusted adapter carries it -- the way scheduled tasks reach
// the live cron service -- an overwrite here could not be undone, so it is not
// offered: the operator deletes the chat through Trash, then imports.

import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { listChats } from "../chat-catalog/store.js";
import { getProject } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  appendAttachmentManifestToText,
  extractAttachmentManifestFromText,
  type ChatAttachmentManifestRef,
} from "../sessions/chat-attachment-manifest.js";
import { restoreChatSession } from "../sessions/session-restore.js";
import { workspaceGet } from "../workspaces/manager.js";
import { assertUnder, mappedId, readJsonFromStaging } from "./apply-fs.js";
import type { EntityApplier } from "./apply-types.js";
import { flowArchiveSegment } from "./pack-flows.js";

/** Structural copy of the packer's bundle. Kept here so the applier does not
 *  import the pack side, matching how the Memory Space applier works. */
export type ChatBundle = {
  bundleVersion: number;
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string | null;
  titleSource?: "user" | "auto" | "derived" | "system" | null;
  header?: { version?: number; easySessionVersion?: number; timestamp?: string };
  catalogue?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
  links?: {
    parentSessionKey?: string | null;
    childSessionKeys?: string[];
    handoffFromSessionKey?: string | null;
  };
  attachments?: Array<
    ChatAttachmentManifestRef & {
      archivePath?: string;
      missing?: boolean;
    }
  >;
  transcript: { path: string; entryLines?: number; bytes?: number; redacted?: boolean };
};

/**
 * Rewrite the agent segment of an agent-scoped session key.
 *
 * A chat's identity contains its agent (`agent:<agentId>:<rest>`), so a chat
 * restored onto a different agent needs a different key. Anything that is not
 * an agent-scoped key is returned unchanged.
 */
export function rewriteSessionKeyAgent(sessionKey: string, agentId: string): string {
  const parts = sessionKey.split(":");
  if (parts.length < 3 || parts[0].toLowerCase() !== "agent") {
    return sessionKey;
  }
  parts[1] = agentId;
  return parts.join(":");
}

/** Map a source session key onto its target, following the reviewed entity map. */
function mappedSessionKey(
  ctx: Parameters<EntityApplier["apply"]>[1],
  sourceKey: string | null | undefined,
): string | null {
  const key = sourceKey?.trim();
  if (!key) {
    return null;
  }
  return ctx.entityIdMap?.[`chat:${key}`] ?? key;
}

/**
 * A chat exists here only while it is LIVE.
 *
 * `getChat` returns a row for a chat sitting in Trash as well, and treating
 * that as a collision would make the one documented way to replace a chat --
 * move it to Trash, then import -- refuse for exactly the chats the operator
 * has already cleared out of the way. The active catalogue view is the same
 * one the sidebar reads, so this agrees with what the operator can see.
 */
function liveChatExists(sessionKey: string): boolean {
  return listChats({ sessionKeys: [sessionKey], limit: 1 }).length > 0;
}

export const chatApplier: EntityApplier = {
  type: "chat",
  exists(id) {
    return liveChatExists(id);
  },
  async apply(entity, ctx) {
    const bundle = readJsonFromStaging<ChatBundle>(ctx.stagingDir, `chats/${flowArchiveSegment(entity.id)}/chat.json`);
    if (bundle.sessionKey !== entity.id) {
      throw new Error(`chat id mismatch: ${entity.id}`);
    }

    const targetAgentId = mappedId(ctx, "agent", bundle.agentId) ?? bundle.agentId;
    const targetKey = ctx.targetId ?? rewriteSessionKeyAgent(entity.id, targetAgentId);
    const existing = liveChatExists(targetKey);
    if (existing) {
      if (ctx.resolution === "skip") {
        return false;
      }
      throw new Error(
        `chat '${targetKey}' already exists here and cannot be overwritten by an import. ` +
          "Move the existing chat to Trash first, then import: replacing it in place would leave its " +
          "current conversation orphaned with no Trash record to restore from.",
      );
    }

    const projectId = ctx.projectIdMap?.[bundle.projectId] ?? bundle.projectId;
    const targetProjectId = projectExists(projectId) ? projectId : DEFAULT_PROJECT_ID;

    const workspaceIdMap = new Map<string, string>();
    for (const ref of bundle.attachments ?? []) {
      const target = mappedId(ctx, "workspace", ref.workspaceId);
      if (target && target !== ref.workspaceId) {
        workspaceIdMap.set(ref.workspaceId, target);
      }
    }

    const restored = await restoreChatSession({
      agentId: targetAgentId,
      sessionKey: targetKey,
      sessionId: bundle.sessionId,
      sourceTranscriptPath: join(ctx.stagingDir, bundle.transcript.path),
      runtime: bundle.runtime ?? {},
      catalogue: bundle.catalogue ?? {},
      projectId: targetProjectId,
      title: bundle.title,
      titleSource: bundle.titleSource ?? undefined,
      parentSession: mappedSessionKey(ctx, bundle.links?.parentSessionKey),
      transformLine:
        workspaceIdMap.size > 0 ? (line) => rewriteAttachmentWorkspaceIds(line, workspaceIdMap) : undefined,
    });
    ctx.fsUndo?.push(restored.undo);

    await restoreAttachments(bundle, ctx);
    return true;
  },
};

function projectExists(projectId: string): boolean {
  try {
    return getProject(projectId) !== null;
  } catch {
    return false;
  }
}

/**
 * Copy each packed upload back into its (possibly remapped) workspace.
 *
 * A workspace that is neither in the archive nor on this instance is not an
 * error: the chat still restores and reads correctly, and the attachment is
 * left for the operator to repair. Refusing the whole conversation over one
 * missing upload would be the wrong trade.
 */
async function restoreAttachments(bundle: ChatBundle, ctx: Parameters<EntityApplier["apply"]>[1]): Promise<void> {
  for (const ref of bundle.attachments ?? []) {
    if (!ref.archivePath || ref.missing) {
      continue;
    }
    const stagedPath = join(ctx.stagingDir, ref.archivePath);
    if (!existsSync(stagedPath)) {
      continue;
    }
    const targetWorkspaceId = mappedId(ctx, "workspace", ref.workspaceId) ?? ref.workspaceId;
    const workspace = await workspaceGet(targetWorkspaceId);
    if (!workspace?.localPath) {
      continue;
    }
    const destination = assertUnder(workspace.localPath, ref.path);
    if (existsSync(destination)) {
      // An upload already at that path is the same file by construction (the
      // path is content-addressed by the uploader), and overwriting a live
      // workspace file is not this applier's business.
      continue;
    }
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(stagedPath, destination);
    ctx.fsUndo?.push(() => {
      rmSync(destination, { force: true });
    });
  }
}

/**
 * Rewrite the workspace ids inside a transcript line's attachment manifest.
 *
 * Only lines that carry a manifest are touched, and only when the message
 * content is plain text (which is how the chat append path writes an upload).
 * Everything else is returned byte for byte.
 */
export function rewriteAttachmentWorkspaceIds(line: string, workspaceIdMap: Map<string, string>): string {
  if (!line.includes("<chat-attachments>")) {
    return line;
  }
  let parsed: { message?: { content?: unknown } };
  try {
    parsed = JSON.parse(line) as { message?: { content?: unknown } };
  } catch {
    return line;
  }
  const content = parsed.message?.content;
  if (typeof content !== "string") {
    return line;
  }
  const extracted = extractAttachmentManifestFromText(content);
  if (extracted.attachments.length === 0) {
    return line;
  }
  const remapped = extracted.attachments.map((ref) => ({
    ...ref,
    workspaceId: workspaceIdMap.get(ref.workspaceId) ?? ref.workspaceId,
  }));
  parsed.message!.content = appendAttachmentManifestToText(extracted.text, remapped);
  return JSON.stringify(parsed);
}
