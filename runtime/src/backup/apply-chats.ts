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
import { isTopLevelMarker, leadKeyOf, TOP_LEVEL_MARKER } from "../sessions/session-lineage.js";
import { restoreChatSession } from "../sessions/session-restore.js";
import { workspaceGet } from "../workspaces/manager.js";
import { assertUnder, mappedId, readJsonFromStaging } from "./apply-fs.js";
import type { ApplyContext, EntityApplier } from "./apply-types.js";
import { restoreChatPicture, type ChatBundlePicture } from "./chat-picture-pack.js";
import { flowArchiveSegment } from "./pack-flows.js";
import { portableChatRuntime } from "./portable-chat-runtime.js";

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
  header?: { version?: number; playerOneSessionVersion?: number; timestamp?: string };
  catalogue?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
  links?: {
    /** Who the chat reports to now; absent from bundles written before 2026-11-16. */
    reportsTo?: string | null;
    /** Bundle version 2: the row's own field. Version 1: the lead, whichever field held it. */
    parentSessionKey?: string | null;
    /** Bundle version 2 only. */
    spawnedBy?: string | null;
    /** Bundle version 2 only. */
    rootSessionKey?: string | null;
    childSessionKeys?: string[];
    handoffFromSessionKey?: string | null;
  };
  attachments?: Array<
    ChatAttachmentManifestRef & {
      archivePath?: string;
      missing?: boolean;
    }
  >;
  picture?: ChatBundlePicture;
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

/**
 * The key a source chat has on this instance.
 *
 * The plan's map wins when it names a different chat (a missing dependency
 * the operator mapped to a live chat, a resolved collision). Otherwise it is
 * the source key with its agent segment rewritten through the agent map, so
 * a chat restored onto another agent and every link pointing at it agree on
 * its name: the chat's own key and its links go through this one rule.
 */
export function targetChatKey(ctx: Pick<ApplyContext, "entityIdMap">, sourceKey: string): string {
  const planned = ctx.entityIdMap?.[`chat:${sourceKey}`];
  if (planned && planned !== sourceKey) {
    return planned;
  }
  const parts = sourceKey.split(":");
  if (parts.length < 3 || parts[0].toLowerCase() !== "agent") {
    return sourceKey;
  }
  return rewriteSessionKeyAgent(sourceKey, mappedId(ctx, "agent", parts[1]) ?? parts[1]);
}

/**
 * Where a link points on this instance, or null when it points nowhere.
 *
 * A linked chat is reachable when the plan names it (it is restored, or kept,
 * by this same import: a child is written before its parent, so the parent
 * is known only by the plan at that point) or when it is live here already.
 * A link to a chat that is neither is dropped rather than left dangling, as
 * the chat export design says.
 */
function linkedChatKey(ctx: ApplyContext, sourceKey: unknown): string | null {
  const key = typeof sourceKey === "string" ? sourceKey.trim() : "";
  if (!key) {
    return null;
  }
  const target = targetChatKey(ctx, key);
  return ctx.entityIdMap?.[`chat:${key}`] !== undefined || liveChatExists(target) ? target : null;
}

/**
 * The chat's links, mapped to this instance.
 *
 * A version 1 bundle recorded the lead under `parentSessionKey` whichever row
 * field held it; it is written back as `spawnedBy`, the field the spawn paths
 * write and every reader checks first. The root travels when the archive had
 * it and it is reachable; otherwise the seam derives one from the lead.
 */
function mappedLineage(bundle: ChatBundle, ctx: ApplyContext) {
  const links = bundle.links ?? {};
  const versionOne = (bundle.bundleVersion ?? 1) < 2;
  const spawnedBy = linkedChatKey(ctx, versionOne ? (links.parentSessionKey ?? links.spawnedBy) : links.spawnedBy);
  const parentSessionKey = versionOne ? null : linkedChatKey(ctx, links.parentSessionKey);
  // A chat detached from its lead stays detached, though its starter came in with it.
  const reportsTo = versionOne
    ? null
    : isTopLevelMarker(links.reportsTo)
      ? TOP_LEVEL_MARKER
      : linkedChatKey(ctx, links.reportsTo);
  return {
    reportsTo,
    spawnedBy,
    parentSessionKey,
    rootSessionKey: leadKeyOf({
      reportsTo: reportsTo ?? undefined,
      spawnedBy: spawnedBy ?? undefined,
      parentSessionKey: parentSessionKey ?? undefined,
    })
      ? linkedChatKey(ctx, links.rootSessionKey)
      : null,
    childSessionKeys: (links.childSessionKeys ?? [])
      .map((key) => linkedChatKey(ctx, key))
      .filter((key): key is string => key !== null),
  };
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
    const targetKey = targetChatKey(ctx, entity.id);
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

    const lineage = mappedLineage(bundle, ctx);
    // A handoff names the chat it came from, and is dropped when that chat is not here.
    const catalogue: Record<string, unknown> = { ...bundle.catalogue };
    const handoffFrom = linkedChatKey(ctx, bundle.links?.handoffFromSessionKey ?? catalogue.handoffFromSessionKey);
    catalogue.handoffFromSessionKey = handoffFrom;
    catalogue.handoffFromAgentId = handoffFrom ? mappedId(ctx, "agent", catalogue.handoffFromAgentId) : null;

    const participationMode = ctx.instanceOperatorParticipation;
    const recordOperatorParticipation =
      participationMode?.mode === "skip-all"
        ? false
        : participationMode?.mode === "skip-keys"
          ? !participationMode.coveredSessionKeys.has(targetKey) && !participationMode.coveredSessionKeys.has(entity.id)
          : true;

    const restored = await restoreChatSession({
      agentId: targetAgentId,
      sessionKey: targetKey,
      sessionId: bundle.sessionId,
      sourceTranscriptPath: join(ctx.stagingDir, bundle.transcript.path),
      // Only the fields an export writes, whatever the archive holds: a field
      // added to it by hand (a stored last turn, a helper's workspace, a path)
      // never reaches the row.
      runtime: portableChatRuntime(bundle.runtime),
      lineage,
      catalogue,
      projectId: targetProjectId,
      title: bundle.title,
      titleSource: bundle.titleSource ?? undefined,
      transformLine:
        workspaceIdMap.size > 0 ? (line) => rewriteAttachmentWorkspaceIds(line, workspaceIdMap) : undefined,
      recordOperatorParticipation,
      ...(ctx.actor ? { operatorActor: ctx.actor } : {}),
      ...(ctx.isFullRestore ? { isFullRestore: true } : {}),
    });
    ctx.fsUndo?.push(restored.undo);

    await restoreAttachments(bundle, ctx);
    await restoreChatPicture({ bundle, targetKey, ctx });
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
