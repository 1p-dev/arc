/**
 * `workspaces/tools.ts`, split by responsibility (chunk 08). Bodies are
 * verbatim from the module that moved; `tools.ts` re-exports these so no
 * consumer and no seam entry changed.
 */

import { lstatSync, realpathSync } from "fs";
import * as path from "path";
import { isSamePath, isWithin } from "../../canon/paths.js";
import { getFlowdownCompileDispatch } from "../../flowdown/compile-dispatch-registry.js";
import { getJob, getJobIdForSession } from "../../jobs/store/jobs.js";
import type { WorkspaceRef } from "../../orchestration/types.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  isPathWithinWorkspace,
  requireWorkspaceBasePathAccess,
  requireWorkspaceFileAccess,
  type WorkspaceAccessRequirement,
  type WorkspaceCallerContext,
} from "../access.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Selecting the guarded commit path makes every mutation revalidate physical
 * containment and reject linked path components immediately before the write. */
export function revalidateWorkspaceCommit(): void {}

/**
 * Scope key for consecutive-rewrite tracking. Sessions are the unit an agent
 * loops within; fall back to the agent when a call has no session.
 */
export function rewriteScope(context: WorkspaceCallerContext): string {
  return context.sessionKey ?? context.agentId ?? "unscoped";
}

export async function resolveAccessibleRef(
  workspaceId: string,
  basePath: string | undefined,
  context: WorkspaceCallerContext,
  requirement: WorkspaceAccessRequirement,
  relativePath?: string,
): Promise<{
  workspaceId: string;
  workspaceRoot: string;
  basePath?: string;
  entitlement?: "workspace" | "job" | "memory";
  ref: WorkspaceRef;
}> {
  const access =
    relativePath !== undefined
      ? await requireWorkspaceFileAccess(workspaceId, basePath, relativePath, context, requirement)
      : await requireWorkspaceBasePathAccess(workspaceId, basePath, context, requirement);
  const uri = access.basePath ? path.join(access.workspace.localPath, access.basePath) : access.workspace.localPath;
  if (access.basePath) {
    let current = path.resolve(access.workspace.localPath);
    try {
      for (const segment of access.basePath.split("/")) {
        current = path.join(current, segment);
        if (lstatSync(current).isSymbolicLink()) {
          throw new Error("workspace_base_path_symlink_not_allowed");
        }
      }
      const workspaceReal = realpathSync(access.workspace.localPath);
      const baseReal = realpathSync(uri);
      if (!isPathWithinWorkspace(workspaceReal, baseReal)) {
        throw new Error("workspace_base_path_outside");
      }
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === "workspace_base_path_symlink_not_allowed" || error.message === "workspace_base_path_outside")
      ) {
        throw error;
      }
      throw new Error("workspace_base_path_unreadable", { cause: error });
    }
  }
  return {
    workspaceId: access.workspace.id,
    workspaceRoot: access.workspace.localPath,
    basePath: access.basePath,
    entitlement: access.entitlement,
    ref: { provider: "local", uri },
  };
}

/**
 * Per-file mutex: serialises concurrent read-modify-write cycles on the same
 * workspace file so two agents writing the same path do not stomp each other.
 * Shared by workspace_edit_file and workspace_write_file, because a write and
 * an edit racing on one file must wait for each other, not just two edits.
 *
 * This used to be a hand-rolled copy of the primitive, carrying a comment that
 * it was inlined "because the plugin deploys as a separate bundle and cannot
 * import from the runtime package". That stopped being true when the tools
 * became runtime code, so it now uses the one implementation everything else
 * uses. The behaviour it has to keep is pinned either side of the collapse by
 * platform-tests/unit/workspace-file-lock-key.test.ts.
 *
 * Held on the process rather than in module scope. The plugin reaches these
 * tools through `easy/plugin-sdk/easy-workspaces`, which the plugin loader
 * evaluates in its own module graph, so a module-scoped queue would be two
 * queues: two callers would each take "the" lock, both read the same bytes,
 * and the second write would discard the first. Nothing throws when that
 * happens -- the file is simply missing an edit -- which is why it is a symbol
 * on the shared singleton rather than a comment asking people to be careful.
 */
export const workspaceFileLock = resolveGlobalSingleton(
  Symbol.for("easy.workspaces.file-lock"),
  () => new KeyedAsyncQueue(),
);

/**
 * Exported for the lock's own tests. NOT on the plugin-sdk seam: the lock is
 * in-process, so a second holder in another module graph would be a second
 * lock, and the parity test asserts this name never crosses.
 *
 * The keys are sorted and de-duplicated before they are taken. Sorting is what
 * stops two opposite `workspace_move_file` calls deadlocking on each other,
 * and the dedupe is what stops a move whose source and destination resolve to
 * one path waiting for itself. Neither shows up as a failure if it regresses:
 * the call hangs.
 */
export async function withWorkspaceFileLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
  const unique = [...new Set(keys)].toSorted();
  const lockAt = (index: number): Promise<T> =>
    index >= unique.length ? fn() : workspaceFileLock.enqueue(unique[index], () => lockAt(index + 1));
  return lockAt(0);
}

// Canonical lock key for a workspace file. resolveAccessibleRef has already folded the
// basePath into ref.uri and the access guard resolves slug/UUID aliases to one
// localPath, so path.resolve collapses every basePath/path split that points
// at the same physical file onto a single key.
export function lockKeyFor(ref: WorkspaceRef, relPath: string): string {
  return path.resolve(ref.uri, relPath);
}

export async function flowdownCompilePlanLockMessage(
  context: WorkspaceCallerContext,
  /**
   * `subtree` marks a target that takes everything under it (a recursive
   * delete). Without it the lock only sees a call aimed AT plan.md, and a tree
   * delete one level up would carry the compiler's bound context away with it.
   */
  targets: Array<{ ref: WorkspaceRef; relPath: string; subtree?: boolean }>,
): Promise<string | null> {
  if (!context.sessionKey) {
    return null;
  }
  const jobId = getJobIdForSession(context.sessionKey);
  if (!jobId) {
    return null;
  }
  const job = await getJob(jobId);
  if (job?.team.config.workflow?.kind !== "flowdown-compile") {
    return null;
  }
  const dispatch = getFlowdownCompileDispatch(jobId, "compiler");
  if (!dispatch?.planHash) {
    return null;
  }
  const workspace = job.workspaces.find((candidate) => candidate.provider === "local" && Boolean(candidate.uri));
  if (!workspace?.uri) {
    return null;
  }
  const planPath = path.resolve(workspace.uri, workspace.path ?? "", "plan.md");
  const hitsPlan = targets.some((target) => {
    const resolved = path.resolve(target.ref.uri, target.relPath);
    // Two routes to one file. The job's workspace uri and the caller's ref can
    // be different spellings of the same directory -- `~/.openclaw` is a
    // symlink onto `~/.easy` on every migrated host -- and a `===` plus a
    // `startsWith` calls them different files, which is the shape that stopped
    // the runtime booting on deploy 93. The canon API folds the spellings.
    // `isWithin` is true for the target itself as well, so the subtree arm only
    // ever widens the first one.
    return isSamePath(resolved, planPath) || (target.subtree === true && isWithin(resolved, planPath));
  });
  if (!hitsPlan) {
    return null;
  }
  // Naming only the lock left the last caller to work out the unlock for
  // itself, and it guessed wrong twice. Say which call re-seals the job.
  return "The Flowdown plan.md is locked because it is the compiler's bound context. Record completion and test evidence in the typed task result. A changed decision needs a re-sealed workflow, not an edit here: the build chat re-runs flowdown_check_capabilities and passes the fresh workflow to job_provide_input (while the job is awaiting operator input) or to job_run with supersedeActiveStage: true (once it is not).";
}
