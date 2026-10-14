import * as nodePath from "path";
import { resolveAgentWorkspaceDirSync } from "../agents/registry/agent-workspace.js";
import { resolveSessionProjectWorkspace } from "../agents/session-project-workspace.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveWorkspaceIdForLocalPathSync } from "../jobs/model/coordination-context.js";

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
 * dead by the time anything used it. The move is not the bug -- the design
 * record (`engram/concepts/problems/assistant-media-rendering.md`) requires the
 * file to be under the workspace before the assistant message is persisted, or
 * the manifest names a file the UI cannot rebuild a URL for. Writing it there to
 * begin with satisfies that and leaves nothing to move.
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
  const projectWorkspace = resolveSessionProjectWorkspace(params.sessionKey);
  const workspaceDir =
    projectWorkspace?.workspaceDir ??
    resolveAgentWorkspaceDirSync(params.agentId?.trim() || "main", {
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

/** `media/inbound`: where a channel message's files land in the chat's workspace. */
export const INBOUND_MEDIA_RELATIVE_DIR = nodePath.posix.join("media", "inbound");

/**
 * Where the files a person sent over a channel (Telegram, WhatsApp, ...) belong:
 * `<workspace>/media/inbound/`, in the same workspace and under the same rules
 * as generated media. A file there is named by a `<chat-attachments>` manifest
 * on the message, which is what the web chat draws, exactly as for a web upload.
 * `null` means no workspace id resolves: the message keeps no manifest and the
 * file stays in the media store.
 */
export function resolveInboundMediaDestination(params: GeneratedMediaParams): GeneratedMediaDestination | null {
  return resolveSessionMediaDestination(params, INBOUND_MEDIA_RELATIVE_DIR);
}

function resolveSessionMediaDestination(
  params: GeneratedMediaParams,
  relativeDir: string,
): GeneratedMediaDestination | null {
  const resolved = resolveGeneratedMediaDir(params);
  if (!resolved) {
    return null;
  }
  const projectWorkspace = resolveSessionProjectWorkspace(params.sessionKey);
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
