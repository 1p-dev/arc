/**
 * The folder a session's pinned files are read from: the session's own
 * workspace, the same answer at creation (when the creator's pins are checked)
 * and at every later delivery, because both ask here with the same inputs.
 *
 * "The session's workspace" is the one a relative path in that chat means
 * everywhere else: the chat's project workspace when it has one, else the
 * agent's registered workspace (a spawned helper's inherited
 * `spawnedWorkspaceDir` first, which is the workspace its runs execute in,
 * `gateway/server-methods/agent.ts`). `media/local-roots.ts` already answers
 * exactly that, through the canon and the agent registry, so it is asked rather
 * than repeated; only its workspaces are used, never its media roots.
 *
 * A pin may be in either of two workspaces (Frank, 2026-11-17): the one above,
 * and the other of the session's own and its chat's project's. A management
 * chat's own workspace is not the project's, and the folder it works from is
 * in the project's (skills run A2). A relative path is read from the first
 * that has it, the one above first; nothing outside both is ever read.
 *
 * A sandboxed session gets no pins in this round. Its runs read their sandbox,
 * never the host workspace (#92 review), and a pin read from the host would
 * hand it host files its own tools cannot open.
 */
import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveSessionMediaLocalRoots } from "../media/local-roots.js";

export type PinnedFilesRoot =
  | {
      ok: true;
      /** The workspace a relative path is read from first, and the one a person's surface lists. */
      root: string;
      /** The session's other workspace a pin may be in, read when `root` does not have the file. */
      also?: string[];
    }
  | { ok: false; reason: "sandboxed" | "no-workspace" };

export function resolvePinnedFilesRoot(params: {
  cfg?: PlayerOneConfig;
  sessionKey: string;
  /** The session entry's `spawnedWorkspaceDir`, when it has one. */
  spawnedWorkspaceDir?: string;
}): PinnedFilesRoot {
  if (resolveSandboxRuntimeStatus({ cfg: params.cfg, sessionKey: params.sessionKey }).sandboxed) {
    return { ok: false, reason: "sandboxed" };
  }
  const { workspaceDir, projectWorkspaceDir, agentWorkspaceDir } = resolveSessionMediaLocalRoots({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    runtimeWorkspaceDir: params.spawnedWorkspaceDir,
  });
  if (!workspaceDir) {
    return { ok: false, reason: "no-workspace" };
  }
  // The other of the two: the media roots already leave the project out for a jailed agent, and so does this.
  const also = [agentWorkspaceDir, projectWorkspaceDir].filter(
    (dir, index, dirs): dir is string => dir !== undefined && dir !== workspaceDir && dirs.indexOf(dir) === index,
  );
  return { ok: true, root: workspaceDir, ...(also.length > 0 ? { also } : {}) };
}
