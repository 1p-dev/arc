/**
 * Shared file verification for Inbox replies and queued-turn inbound read grants:
 * resolves the checked database workspace, refuses symbolic links on the way or at
 * the file, enforces the jailed chat folder rule, and re-checks file-level access
 * on the verified real relative path.
 */

import path from "node:path";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { relativeWithin } from "../canon/paths.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { requireWorkspaceFileAccess } from "../workspaces/access.js";
import { getAgentWorkspaceIdSync } from "../workspaces/manager.js";
import {
  appendAttachmentManifestToText,
  type ChatAttachmentManifestRef,
  extractAttachmentManifestFromText,
  isVoiceRecording,
} from "./chat-attachment-manifest-codec.js";
import { WEB_CHAT_UPLOADS_DIR } from "./inbound-media-dir.js";
import type { InboundFileReadGrantRef, VerifiedInboundFileReadGrant } from "./inbound-read-grants.js";
import { placeJailedChatWebUploads } from "./jailed-chat-web-uploads.js";
import {
  resolveMissingJailedChatUploadFile,
  resolveMissingWorkspaceFilePath,
  resolveVerifiedJailedChatUploadFile,
  resolveVerifiedWorkspaceFilePath,
} from "./web-upload-attachment-paths.js";

export async function verifyWorkspaceFileForSession(params: {
  sessionKey?: string;
  projectId?: string;
  agentId: string;
  jailed: boolean;
  ownWorkspaceId: string | null | undefined;
  workspaceId: string;
  rawPath: string;
  allowPendingJailedUpload?: boolean;
}): Promise<VerifiedInboundFileReadGrant> {
  const { sessionKey, projectId, agentId, jailed, ownWorkspaceId, workspaceId, rawPath, allowPendingJailedUpload } =
    params;
  if (jailed && (!ownWorkspaceId || workspaceId !== ownWorkspaceId)) {
    throw new Error("not_in_the_chats_folder");
  }
  const accessContext = {
    agentId,
    ...(sessionKey ? { sessionKey } : {}),
    ...(projectId ? { projectId } : {}),
  };
  const accessible = await requireWorkspaceFileAccess(workspaceId, undefined, rawPath, accessContext, "use");
  const canonicalWorkspaceId = accessible.workspace?.id?.trim();
  const localPath = accessible.workspace?.localPath?.trim();
  if (!canonicalWorkspaceId || !localPath) {
    throw new Error("workspace_missing_local_path");
  }
  const verified = jailed
    ? await resolveVerifiedJailedChatUploadFile({
        sessionKey,
        workspaceDir: localPath,
        rawPath,
        allowPendingUpload: allowPendingJailedUpload,
      })
    : await resolveVerifiedWorkspaceFilePath(localPath, rawPath);
  if (!verified) {
    throw new Error(jailed ? "not_in_the_chats_folder" : "invalid_file_path");
  }
  // Re-check file-level access on the verified real relative path so Memory roots and access changes always apply.
  await requireWorkspaceFileAccess(canonicalWorkspaceId, undefined, verified.relativePath, accessContext, "use");
  return {
    workspaceId: canonicalWorkspaceId,
    workspaceRoot: verified.realRoot,
    relativePath: verified.relativePath,
    realPath: verified.realPath,
  };
}

/**
 * Confirm whether a failed file lookup was specifically an authorized file that
 * is now absent (`ENOENT`) on disk, with no symbolic links on existing parent
 * directories and still inside the jailed chat folder when jailed. Returns null
 * for revoked access, Memory Space paths, symbolic links, or unauthorized paths.
 */
async function detectMissingAuthorizedFile(params: {
  sessionKey: string;
  agentId: string;
  jailed: boolean;
  ownWorkspaceId: string | null | undefined;
  workspaceId: string;
  rawPath: string;
  allowPendingJailedUpload?: boolean;
}): Promise<{ workspaceId: string; relativePath: string } | null> {
  const { sessionKey, agentId, jailed, ownWorkspaceId, workspaceId, rawPath, allowPendingJailedUpload } = params;
  if (jailed && (!ownWorkspaceId || workspaceId !== ownWorkspaceId)) {
    return null;
  }
  const accessible = await requireWorkspaceFileAccess(workspaceId, undefined, rawPath, { agentId, sessionKey }, "use");
  const canonicalWorkspaceId = accessible.workspace?.id?.trim();
  const localPath = accessible.workspace?.localPath?.trim();
  if (!canonicalWorkspaceId || !localPath) {
    return null;
  }
  const missing = jailed
    ? await resolveMissingJailedChatUploadFile({
        sessionKey,
        workspaceDir: localPath,
        rawPath,
        allowPendingUpload: allowPendingJailedUpload,
      })
    : await resolveMissingWorkspaceFilePath(localPath, rawPath);
  if (!missing) {
    return null;
  }
  // Re-check file-level access on the normalized relative path so Memory roots never report "missing".
  await requireWorkspaceFileAccess(
    canonicalWorkspaceId,
    undefined,
    missing.relativePath,
    { agentId, sessionKey },
    "use",
  );
  return {
    workspaceId: canonicalWorkspaceId,
    relativePath: missing.relativePath,
  };
}

/**
 * Re-verify durable queued-turn file read grants right before a turn runs.
 * Returns verified grants for existing files, `missing` refs ONLY for authorized
 * files confirmed absent (`ENOENT`), and `unavailable` refs for any grant that
 * failed verification for any other reason (revoked access, link, out of jail).
 */
export async function resolveInboundFileReadGrantsWithStatus(params: {
  sessionKey: string;
  grants: readonly InboundFileReadGrantRef[] | undefined;
}): Promise<{
  grants: VerifiedInboundFileReadGrant[];
  missing: InboundFileReadGrantRef[];
  unavailable: InboundFileReadGrantRef[];
}> {
  if (!params.grants || params.grants.length === 0) {
    return { grants: [], missing: [], unavailable: [] };
  }
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return { grants: [], missing: [], unavailable: [] };
  }
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  const ownWorkspaceId = getAgentWorkspaceIdSync(agentId);
  const jailed = isAgentJailed(agentId, { sessionKey });
  const verified: VerifiedInboundFileReadGrant[] = [];
  const missing: InboundFileReadGrantRef[] = [];
  const unavailable: InboundFileReadGrantRef[] = [];
  const seenVerified = new Set<string>();
  const seenMissing = new Set<string>();
  const seenUnavailable = new Set<string>();
  for (const grant of params.grants) {
    try {
      const resolved = await verifyWorkspaceFileForSession({
        sessionKey,
        agentId,
        jailed,
        ownWorkspaceId,
        workspaceId: grant.workspaceId,
        rawPath: grant.path,
        allowPendingJailedUpload: false,
      });
      const key = `${resolved.workspaceId}:${resolved.realPath}`;
      if (!seenVerified.has(key)) {
        seenVerified.add(key);
        verified.push(resolved);
      }
      continue;
    } catch {
      // Fall through to distinguish an authorized deleted file from any other refusal.
    }
    let confirmedMissing: { workspaceId: string; relativePath: string } | null = null;
    try {
      confirmedMissing = await detectMissingAuthorizedFile({
        sessionKey,
        agentId,
        jailed,
        ownWorkspaceId,
        workspaceId: grant.workspaceId,
        rawPath: grant.path,
        allowPendingJailedUpload: false,
      });
    } catch {
      confirmedMissing = null;
    }
    if (confirmedMissing) {
      const key = `${confirmedMissing.workspaceId}:${confirmedMissing.relativePath}`;
      if (!seenMissing.has(key)) {
        seenMissing.add(key);
        missing.push(grant);
      }
    } else {
      const key = `${grant.workspaceId}:${grant.path}`;
      if (!seenUnavailable.has(key)) {
        seenUnavailable.add(key);
        unavailable.push(grant);
      }
    }
  }
  return { grants: verified, missing, unavailable };
}

/**
 * Re-verify durable queued-turn file read grants right before a turn runs.
 * Any grant whose file is missing, swapped for a link, outside a jailed chat's
 * folder, or no longer authorized for this session is dropped (fail closed).
 */
export async function resolveVerifiedInboundFileReadGrants(params: {
  sessionKey: string;
  grants: readonly InboundFileReadGrantRef[] | undefined;
}): Promise<VerifiedInboundFileReadGrant[]> {
  return (await resolveInboundFileReadGrantsWithStatus(params)).grants;
}

function normalizePosixPath(rawPath: string): string {
  return path.posix.normalize(rawPath.replace(/\\/g, "/"));
}

function isUnderWebUploadsDir(rawPath: string): boolean {
  const normalized = normalizePosixPath(rawPath);
  return (
    !path.posix.isAbsolute(normalized) && Boolean(relativeWithin(WEB_CHAT_UPLOADS_DIR, normalized, { realpath: false }))
  );
}

/**
 * Rewrite ONLY already-verified placements inside `text`'s `<chat-attachments>`
 * manifest, never invoking `placeJailedChatWebUploads` on unverified manifest entries.
 */
function rewriteVerifiedManifestPlacements(
  text: string,
  placedByOriginalKey: ReadonlyMap<string, { workspaceId: string; path: string }>,
): string {
  if (placedByOriginalKey.size === 0 || !text.includes("<chat-attachments>")) {
    return text;
  }
  const extracted = extractAttachmentManifestFromText(text);
  if (extracted.attachments.length === 0) {
    return text;
  }
  let changed = false;
  const updated = extracted.attachments.map((ref) => {
    const replacement = placedByOriginalKey.get(`${ref.workspaceId}:${normalizePosixPath(ref.path)}`);
    if (!replacement) {
      return ref;
    }
    if (replacement.workspaceId !== ref.workspaceId || replacement.path !== ref.path) {
      changed = true;
    }
    return { ...ref, workspaceId: replacement.workspaceId, path: replacement.path };
  });
  return changed ? appendAttachmentManifestToText(extracted.text, updated) : text;
}

/**
 * Normalize queued `input.attachments` at drain time so rows queued before an
 * update still go through safely:
 * - A sandboxed agent's recording or Inbox picture still waiting under
 *   `attachments/` is checked on its original path first, placed into
 *   `media/inbound/<chat>/operator/`, re-checked, and deduplicated so duplicate
 *   pre-update voice notes transcribe once. Only verified entries are rewritten
 *   in `text`'s manifest.
 * - A non-recording attachment (such as a pre-update Inbox picture) that can no
 *   longer be verified is omitted rather than dropping the turn. Its file name
 *   is classified as `missingFileNames` ONLY when `detectMissingAuthorizedFile`
 *   confirms it is genuinely absent (`ENOENT`) while still authorized; all
 *   other failures go into `unavailableFileNames` ("could not be passed on").
 * - A deleted recording is left in place so it keeps its existing retry/drop behavior.
 */
export async function prepareQueuedAttachmentsForTurn<T extends ChatAttachmentManifestRef>(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  text: string;
  attachments: readonly T[];
  hasCustomPreprocessor?: boolean;
}): Promise<{
  text: string;
  attachments: T[];
  verifiedNonRecordings: VerifiedInboundFileReadGrant[];
  missingFileNames: string[];
  unavailableFileNames: string[];
}> {
  if (params.attachments.length === 0) {
    return {
      text: params.text,
      attachments: [],
      verifiedNonRecordings: [],
      missingFileNames: [],
      unavailableFileNames: [],
    };
  }
  const sessionKey = params.sessionKey.trim();
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  const jailed = isAgentJailed(agentId, { sessionKey });
  const ownWorkspaceId = getAgentWorkspaceIdSync(agentId);

  const resolved: Array<{ ref: T; isRecording: boolean }> = [];
  const verifiedNonRecordings: VerifiedInboundFileReadGrant[] = [];
  const missingFileNames: string[] = [];
  const unavailableFileNames: string[] = [];
  const placedByOriginalKey = new Map<string, { workspaceId: string; path: string }>();

  const classifyFailedNonRecording = async (att: T, allowPendingJailedUpload: boolean): Promise<void> => {
    let confirmedMissing: { workspaceId: string; relativePath: string } | null = null;
    try {
      confirmedMissing = await detectMissingAuthorizedFile({
        sessionKey,
        agentId,
        jailed,
        ownWorkspaceId,
        workspaceId: att.workspaceId,
        rawPath: att.path,
        allowPendingJailedUpload,
      });
    } catch {
      confirmedMissing = null;
    }
    if (confirmedMissing) {
      missingFileNames.push(att.fileName);
    } else {
      unavailableFileNames.push(att.fileName);
    }
  };

  for (const att of params.attachments) {
    const recording = isVoiceRecording(att) || att.mimeType.startsWith("audio/");

    // Pre-update jailed row still naming `attachments/...`: verify original -> place -> re-verify.
    if (jailed && isUnderWebUploadsDir(att.path)) {
      try {
        const orig = await verifyWorkspaceFileForSession({
          sessionKey,
          agentId,
          jailed: true,
          ownWorkspaceId,
          workspaceId: att.workspaceId,
          rawPath: att.path,
          allowPendingJailedUpload: true,
        });
        const placedManifest = await placeJailedChatWebUploads({
          cfg: params.cfg,
          sessionKey,
          message: appendAttachmentManifestToText("", [{ ...att, workspaceId: orig.workspaceId }]),
        });
        const placedRef = extractAttachmentManifestFromText(placedManifest).attachments[0];
        if (!placedRef) {
          throw new Error("jailed_placement_failed");
        }
        const finalVerified = await verifyWorkspaceFileForSession({
          sessionKey,
          agentId,
          jailed: true,
          ownWorkspaceId,
          workspaceId: placedRef.workspaceId,
          rawPath: placedRef.path,
          allowPendingJailedUpload: false,
        });
        const normalizedOrigPath = normalizePosixPath(att.path);
        const target = { workspaceId: finalVerified.workspaceId, path: finalVerified.relativePath };
        placedByOriginalKey.set(`${att.workspaceId}:${normalizedOrigPath}`, target);
        placedByOriginalKey.set(`${orig.workspaceId}:${orig.relativePath}`, target);
        resolved.push({
          ref: { ...att, workspaceId: finalVerified.workspaceId, path: finalVerified.relativePath },
          isRecording: recording,
        });
        if (!recording) {
          verifiedNonRecordings.push(finalVerified);
        }
        continue;
      } catch {
        if (!recording) {
          await classifyFailedNonRecording(att, true);
          continue;
        }
        // Recording that could not be placed: check below whether a placed copy is already present;
        // otherwise keep it so a deleted recording preserves its existing retry/drop behavior.
        resolved.push({ ref: att, isRecording: true });
        continue;
      }
    }

    // Non-recording attachment (e.g. a pre-update Inbox picture): verify before handing to the preprocessor
    // so an unavailable or missing file never drops the turn.
    if (!recording && !params.hasCustomPreprocessor) {
      try {
        const verified = await verifyWorkspaceFileForSession({
          sessionKey,
          agentId,
          jailed,
          ownWorkspaceId,
          workspaceId: att.workspaceId,
          rawPath: att.path,
          allowPendingJailedUpload: false,
        });
        resolved.push({
          ref: { ...att, workspaceId: verified.workspaceId, path: verified.relativePath },
          isRecording: false,
        });
        verifiedNonRecordings.push(verified);
      } catch {
        await classifyFailedNonRecording(att, false);
      }
      continue;
    }

    resolved.push({ ref: att, isRecording: recording });
  }

  const text = rewriteVerifiedManifestPlacements(params.text, placedByOriginalKey);

  // Deduplicate by `${workspaceId}:${path}`, and if a pre-update jailed voice note already has a placed
  // copy in `media/inbound/<chat>/operator/`, drop any unplaced duplicate under `attachments/` with the same
  // workspace and fileName (e.g. if the original under `attachments/` was removed after placement).
  const placedRecordingKeys = new Set<string>();
  for (const entry of resolved) {
    if (entry.isRecording && jailed && !isUnderWebUploadsDir(entry.ref.path)) {
      placedRecordingKeys.add(`${entry.ref.workspaceId}:${entry.ref.fileName}`);
    }
  }
  const seen = new Set<string>();
  const deduped: T[] = [];
  for (const entry of resolved) {
    if (
      entry.isRecording &&
      jailed &&
      isUnderWebUploadsDir(entry.ref.path) &&
      placedRecordingKeys.has(`${entry.ref.workspaceId}:${entry.ref.fileName}`)
    ) {
      continue;
    }
    const key = `${entry.ref.workspaceId}:${entry.ref.path}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(entry.ref);
  }

  return { text, attachments: deduped, verifiedNonRecordings, missingFileNames, unavailableFileNames };
}
