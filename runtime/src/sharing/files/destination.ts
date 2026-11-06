/**
 * The two strings the share-files consumer hands the transfer component, and
 * where a received set lands (private-repo/1p/plans/shared-documents/ D2, D4 as amended,
 * lanes/files-and-wake.md L3 to L5).
 *
 * The component stores both verbatim in 1p.db and hands them back after a
 * restart: the SOURCE REFERENCE names an outbox snapshot by its send tag, and
 * the DESTINATION HANDLE names the share by this side's local id, the sender,
 * the send, the announced filename and hash and the set. Both carry the
 * consumer's prefix, are written with a fixed key order (a repeated `accept`
 * compares the handle by string equality) and are refused when this module did
 * not write them.
 *
 * Where a set lands is decided HERE, from this side's own rows, every time it
 * is asked: the share chat's own agent's workspace (never a project's), under
 * `shared/<shareTag>/incoming/<memberTag>/<sendTag>/`, every segment this
 * side's digest (finding 4). A jailed, imported or workspace-less agent has no
 * landing; core refuses such an agent a share at create and at ask (Q9).
 */

import { agentHasLocalResourcePrincipal, isAgentJailed } from "../../agents/policy/local-resource-principal.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { getAgentWorkspaceIdSync } from "../../workspaces/manager.js";
import { isOutboxTag } from "../outbox.js";
import { isShareUuid, readShareFilename, shareIncomingFolder } from "../paths.js";
import type { ShareRecord } from "../store-rows.js";

/** Every source reference and destination handle the share-files consumer writes. */
export const SHARE_FILES_HANDLE_PREFIX = "share-files:";
/** The transfer purpose kind of every share set (D2). */
export const SHARE_FILES_PURPOSE_KIND = "share-files";

const SHA256 = /^[a-f0-9]{64}$/;
const SET_ID = /^[a-f0-9]{64}$/;

function decodeJson(handle: string): Record<string, unknown> | null {
  if (!handle.startsWith(SHARE_FILES_HANDLE_PREFIX)) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(handle.slice(SHARE_FILES_HANDLE_PREFIX.length));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function encodeShareFilesSourceRef(sendTag: string): string {
  return `${SHARE_FILES_HANDLE_PREFIX}${JSON.stringify({ v: 1, sendTag })}`;
}

export function decodeShareFilesSourceRef(sourceRef: string): { sendTag: string } | null {
  const value = decodeJson(sourceRef);
  return value?.v === 1 && isOutboxTag(value.sendTag) && Object.keys(value).length === 2
    ? { sendTag: value.sendTag }
    : null;
}

export type ShareFilesDestination = {
  v: 1;
  /** This side's `shares.local_id` (finding 1). */
  shareLocalId: string;
  /** The sender's participant id. */
  participantId: string;
  sendId: string;
  filename: string;
  sha256: string;
  setId: string;
};

const DESTINATION_KEYS = ["v", "shareLocalId", "participantId", "sendId", "filename", "sha256", "setId"] as const;

export function encodeShareFilesDestination(destination: Omit<ShareFilesDestination, "v">): string {
  const ordered: ShareFilesDestination = {
    v: 1,
    shareLocalId: destination.shareLocalId,
    participantId: destination.participantId,
    sendId: destination.sendId,
    filename: destination.filename,
    sha256: destination.sha256,
    setId: destination.setId,
  };
  return `${SHARE_FILES_HANDLE_PREFIX}${JSON.stringify(ordered)}`;
}

export function decodeShareFilesDestination(handle: string): ShareFilesDestination | null {
  const value = decodeJson(handle);
  if (!value || Object.keys(value).length !== DESTINATION_KEYS.length || value.v !== 1) {
    return null;
  }
  const filename = readShareFilename(value.filename);
  if (
    typeof value.shareLocalId !== "string" ||
    !value.shareLocalId ||
    !isShareUuid(value.participantId) ||
    !isShareUuid(value.sendId) ||
    !filename.ok ||
    typeof value.sha256 !== "string" ||
    !SHA256.test(value.sha256) ||
    typeof value.setId !== "string" ||
    !SET_ID.test(value.setId)
  ) {
    return null;
  }
  const decoded: ShareFilesDestination = {
    v: 1,
    shareLocalId: value.shareLocalId,
    participantId: value.participantId,
    sendId: value.sendId,
    filename: filename.filename,
    sha256: value.sha256,
    setId: value.setId,
  };
  // Only a handle this module wrote: the same fields in the same order, nothing added.
  return encodeShareFilesDestination(decoded) === handle ? decoded : null;
}

export type ShareFilesLanding = {
  workspaceId: string;
  /** The share chat's own agent, whose `manage` writes the file. */
  actorAgentId: string;
  sessionKey: string;
  /** Workspace-relative: `shared/<shareTag>/incoming/<memberTag>/<sendTag>`. */
  folder: string;
};

/**
 * The workspace every send of a share chat lands in on this side: the chat's
 * own agent's, never a project's. In a chat filed in a project the copy is the
 * project's file, so the two differ there (the third live journey, F8).
 */
export function shareLandingWorkspaceId(
  sessionKey: string,
  deps: { agentIdOf?: (sessionKey: string) => string; workspaceIdOf?: (agentId: string) => string | null } = {},
): string | null {
  const agentId = (deps.agentIdOf ?? resolveAgentIdFromSessionKey)(sessionKey);
  return agentId ? (deps.workspaceIdOf ?? getAgentWorkspaceIdSync)(agentId) : null;
}

/** Where one send from one member lands on this side, or null when this side has nowhere to put it. */
export function resolveShareFilesLanding(
  share: Pick<ShareRecord, "localSessionKey" | "ownerKeyId" | "shareId">,
  participantId: string,
  sendId: string,
  deps: {
    agentIdOf?: (sessionKey: string) => string;
    workspaceIdOf?: (agentId: string) => string | null;
    mayLand?: (agentId: string) => boolean;
  } = {},
): ShareFilesLanding | null {
  const sessionKey = share.localSessionKey?.trim();
  if (!sessionKey || !isShareUuid(participantId) || !isShareUuid(sendId)) {
    return null;
  }
  const actorAgentId = (deps.agentIdOf ?? resolveAgentIdFromSessionKey)(sessionKey);
  const mayLand =
    deps.mayLand ?? ((agentId: string) => agentHasLocalResourcePrincipal(agentId) && !isAgentJailed(agentId));
  if (!actorAgentId || !mayLand(actorAgentId)) {
    return null;
  }
  const workspaceId = shareLandingWorkspaceId(sessionKey, deps);
  if (!workspaceId) {
    return null;
  }
  return {
    workspaceId,
    actorAgentId,
    sessionKey,
    folder: shareIncomingFolder(share.ownerKeyId, share.shareId, participantId, sendId),
  };
}
