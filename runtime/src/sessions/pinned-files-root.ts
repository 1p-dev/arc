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
 * than repeated; only its `workspaceDir` is used, never its media roots.
 *
 * A sandboxed session gets no pins in this round. Its runs read their sandbox,
 * never the host workspace (#92 review), and a pin read from the host would
 * hand it host files its own tools cannot open.
 */
import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveSessionMediaLocalRoots } from "../media/local-roots.js";

export type PinnedFilesRoot = { ok: true; root: string } | { ok: false; reason: "sandboxed" | "no-workspace" };

export function resolvePinnedFilesRoot(params: {
  cfg?: PlayerOneConfig;
  sessionKey: string;
  /** The session entry's `spawnedWorkspaceDir`, when it has one. */
  spawnedWorkspaceDir?: string;
}): PinnedFilesRoot {
  if (resolveSandboxRuntimeStatus({ cfg: params.cfg, sessionKey: params.sessionKey }).sandboxed) {
    return { ok: false, reason: "sandboxed" };
  }
  const { workspaceDir } = resolveSessionMediaLocalRoots({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    runtimeWorkspaceDir: params.spawnedWorkspaceDir,
  });
  return workspaceDir ? { ok: true, root: workspaceDir } : { ok: false, reason: "no-workspace" };
}
