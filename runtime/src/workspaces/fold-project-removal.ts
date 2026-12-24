// The Fold project of a workspace that is being deleted: removed with it, and
// said when it could not be. The workspace goes either way, because a delete
// must not depend on Fold being up.

import { toolCallConfirmOf } from "../agents/confirm/call.js";
import { factsConfirm } from "../agents/confirm/facts-confirm.js";
import { withTimeout } from "../infra/timeout.js";
import { isFoldConfigured } from "../knowledge/fold-client.js";
import {
  deleteWorkspaceFoldProject,
  type WorkspaceFoldBinding,
  type WorkspaceFoldProjectRemoval,
} from "../knowledge/fold-manager.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { foldProjectClaim } from "../memory-space-registry/index-claims.js";

const log = createSubsystemLogger("workspace-delete");

export const WORKSPACE_DELETE_INDEX_CONFIRM_KIND = "workspace:delete-fold-index";

/** Raised by `confirmWorkspaceFoldIndexDeletion` when the agent must confirm before deleting an indexed workspace. */
export class WorkspaceDeleteConfirmError extends Error {
  constructor(
    readonly code: "confirm_required" | "confirm_reason_required",
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceDeleteConfirmError";
  }
}

/**
 * One-time confirm for `workspace_delete` when a Fold search index would be
 * removed with the workspace. Returns a recorder to call once the delete
 * succeeds, or `null` when no index would go with it (Fold is not configured,
 * or something else here already claims the project).
 */
export function confirmWorkspaceFoldIndexDeletion(input: {
  workspaceId: string;
  workspaceName: string;
  foldProjectId: string;
  params: Record<string, unknown>;
  sessionKey?: string;
  runId?: string;
}): (() => void) | null {
  if (
    !isFoldConfigured() ||
    foldProjectClaim({ id: input.foldProjectId, slug: input.foldProjectId }, { workspaceId: input.workspaceId }) !==
      null
  ) {
    return null;
  }
  const label = input.workspaceName || input.workspaceId;
  const verdict = factsConfirm({
    kind: WORKSPACE_DELETE_INDEX_CONFIRM_KIND,
    confirm: toolCallConfirmOf("workspace_delete", input.params),
    sessionKey: input.sessionKey ?? "",
    runId: input.runId ?? "",
    fingerprint: JSON.stringify([input.workspaceId, input.foldProjectId]),
    facts: `delete workspace '${label}' and remove its search index; the files on disk will stay`,
    summary: `delete workspace '${label}' and remove its search index`,
    intent: "delete it",
    why: "you are deleting this workspace and its search index",
    factsChanged: "the workspace's search index changed since that token was issued",
    data: { workspaceId: input.workspaceId, workspaceName: label, foldProjectId: input.foldProjectId },
  });
  if (!verdict.ok) {
    throw new WorkspaceDeleteConfirmError(verdict.error, verdict.message);
  }
  return verdict.recordConfirmed;
}

/** How long a delete waits for Fold's answer, well inside the web client's own 30 s request limit. */
const FOLD_REMOVAL_WAIT_MS = 10_000;

/** Delete the project, and log one that stays without a holder here. Never throws, so it may also run unawaited. */
export async function removeWorkspaceFoldProject(bound: WorkspaceFoldBinding): Promise<WorkspaceFoldProjectRemoval> {
  const removal = await deleteWorkspaceFoldProject(bound);
  if (removal.outcome === "failed" || removal.outcome === "otherFolder") {
    log.warn("the Fold project of a deleted workspace was not removed", {
      workspaceId: bound.workspaceId,
      foldProjectId: bound.foldProjectId,
      reason: removal.reason,
    });
  }
  return removal;
}

/**
 * The same, for a caller that answers someone. Past the wait it answers
 * `failed`; the removal goes on, and logs its own failure.
 */
export async function removeWorkspaceFoldProjectInTime(
  bound: WorkspaceFoldBinding,
): Promise<WorkspaceFoldProjectRemoval> {
  try {
    return await withTimeout(() => removeWorkspaceFoldProject(bound), {
      timeoutMs: FOLD_REMOVAL_WAIT_MS,
      label: "removing the Fold project",
    });
  } catch (error) {
    return { outcome: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}
