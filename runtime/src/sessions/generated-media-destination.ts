import * as nodePath from "path";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { resolveAgentWorkspaceDirSync } from "../agents/registry/agent-workspace.js";
import { resolveChatUploadLimits, type ChatUploadLimits } from "../agents/sandbox/chat-upload-quota.js";
import { chatUploadRelativeDir } from "../agents/sandbox/chat-uploads.js";
import { resolveSessionProjectWorkspace } from "../agents/session-project-workspace.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveWorkspaceIdForLocalPathSync } from "../jobs/model/coordination-context.js";
import { INBOUND_MEDIA_RELATIVE_DIR } from "./inbound-media-dir.js";

export { INBOUND_MEDIA_RELATIVE_DIR };

/**
 * Where a session's generated media belongs: `<workspace>/media/generated/`.
 *
 * ONE resolver, because two callers have to agree on the answer or the platform
 * breaks its own promise. `assistant-images-hooks` decides where a generated
 * file ends up and what the `<chat-attachments>` manifest names; the
 * `image_generate` tool has to write there in the first place, so that the path
 * it hands back is the path the file is still at when the caller reads it.
 *
 * They used to disagree by construction: the tool wrote into the media store and
 * the hook moved the file out from under the caller when the assistant message
 * carrying its next tool call was written, so the path the tool returned was
 * dead by the time anything used it. The move is not the bug -- assistant
 * media rendering requires the file to be under the workspace before the
 * assistant message is persisted, or the manifest names a file the UI cannot
 * rebuild a URL for. Writing it there to begin with satisfies that and leaves
 * nothing to move.
 *
 * `null` means no workspace id resolves, which is the hook's own bail: nothing
 * is moved, no manifest is stamped, and the file stays where the media store put
 * it. Callers keep their existing behaviour in that case rather than inventing a
 * destination.
 */
export type GeneratedMediaDestination = {
  /** The workspace root the media belongs to. */
  workspaceDir: string;
  /** Its registered workspace id -- the manifest's `workspaceId`. */
  workspaceId: string;
  /** `<workspaceDir>/media/generated`, the directory the file lives in. */
  dir: string;
  /** `media/generated`, the manifest's workspace-relative prefix. */
  relativeDir: string;
  /** A jailed agent's upload quota, which a copy into `dir` is held to. Absent for every other chat. */
  uploadLimits?: ChatUploadLimits;
};

export const GENERATED_MEDIA_RELATIVE_DIR = nodePath.posix.join("media", "generated");

export type GeneratedMediaParams = {
  sessionKey?: string;
  agentId?: string;
  /** The run's workspace, when the caller has one (the hook's ctx does not). */
  runtimeWorkspaceDir?: string;
  config?: PlayerOneConfig;
};

/**
 * The directory alone. Saving a file needs somewhere to put it and nothing
 * more; only the manifest needs the workspace id, so a session whose workspace
 * is not registered still gets its images written to disk exactly as before.
 */
export function resolveGeneratedMediaDir(params: GeneratedMediaParams): {
  workspaceDir: string;
  dir: string;
} | null {
  const projectWorkspace = sessionProjectWorkspace(params);
  const workspaceDir =
    projectWorkspace?.workspaceDir ??
    resolveAgentWorkspaceDirSync(sessionAgentId(params), {
      runtimeWorkspaceDir: params.runtimeWorkspaceDir,
      config: params.config,
    });
  if (!workspaceDir) {
    return null;
  }
  return { workspaceDir, dir: nodePath.join(workspaceDir, "media", "generated") };
}

export function resolveGeneratedMediaDestination(params: GeneratedMediaParams): GeneratedMediaDestination | null {
  return resolveSessionMediaDestination(params, GENERATED_MEDIA_RELATIVE_DIR);
}

/**
 * Where the files a person sent over a channel (Telegram, WhatsApp, ...) belong:
 * `<workspace>/media/inbound/`, in the same workspace and under the same rules
 * as generated media. A file there is named by a `<chat-attachments>` manifest
 * on the message, which is what the web chat draws, exactly as for a web upload.
 * `null` means no workspace id resolves: the message keeps no manifest and the
 * file stays in the media store.
 *
 * A JAILED AGENT'S CHAT is a stranger's (audit item A4): its files go to the
 * chat's own folder, `media/inbound/<chat>/`, in the agent's own workspace,
 * which is what its jail mirrors, and carry the agent's upload quota
 * (`agents/sandbox/chat-uploads.ts`). Never a project's workspace, for any of
 * its media: that is the operator's, on the host and outside the jail. A
 * jailed chat with no session key, or on an instance that cannot name its
 * folder, has no folder of its own and gets `null`.
 */
export function resolveInboundMediaDestination(params: GeneratedMediaParams): GeneratedMediaDestination | null {
  const agentId = sessionAgentId(params);
  if (!isAgentJailed(agentId, { sessionKey: params.sessionKey })) {
    return resolveSessionMediaDestination(params, INBOUND_MEDIA_RELATIVE_DIR);
  }
  const relativeDir = params.sessionKey?.trim() ? chatUploadRelativeDir(params.sessionKey) : undefined;
  if (!relativeDir) {
    return null;
  }
  const destination = resolveSessionMediaDestination(params, relativeDir);
  return destination ? { ...destination, uploadLimits: resolveChatUploadLimits(params.config, agentId) } : null;
}

function sessionAgentId(params: GeneratedMediaParams): string {
  return params.agentId?.trim() || "main";
}

/** The session's project workspace, never for a jailed agent: its jail cannot see one. */
function sessionProjectWorkspace(params: GeneratedMediaParams) {
  return isAgentJailed(sessionAgentId(params), { sessionKey: params.sessionKey })
    ? null
    : resolveSessionProjectWorkspace(params.sessionKey);
}

function resolveSessionMediaDestination(
  params: GeneratedMediaParams,
  relativeDir: string,
): GeneratedMediaDestination | null {
  const resolved = resolveGeneratedMediaDir(params);
  if (!resolved) {
    return null;
  }
  const projectWorkspace = sessionProjectWorkspace(params);
  const workspaceId = projectWorkspace?.workspaceId ?? resolveWorkspaceIdForLocalPathSync(resolved.workspaceDir);
  if (!workspaceId) {
    return null;
  }
  return {
    workspaceDir: resolved.workspaceDir,
    workspaceId,
    dir: nodePath.join(resolved.workspaceDir, ...relativeDir.split("/")),
    relativeDir,
  };
}
