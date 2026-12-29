// After the boot that finished a full restore: settle the import and start the rebuilds.
//
// The boot step (boot-restore.ts) runs before any store opens and leaves its
// outcome in `state/.restore/outcome.json`. Once the runtime is up, this
// records it on the import and in the audit log, then starts what the restore
// cannot carry: a Fold re-attach and index for each restored Workspace that
// was bound at the source and each restored Memory Space (Fold bindings are
// rebuilt on the target's Fold), and a full chat search reindex. The source's
// Fold project ids are forgotten first, so the attach always makes this
// instance's own project: a Fold server both instances reach would otherwise
// hand this one the source's project.
//
// A journal the boot step refused applied nothing, so its hold goes too.
//
// It also settles imports a restart cut short: a background preview or apply
// cannot survive the process that ran it.
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Restore", step 7).

import { existsSync, readFileSync, rmSync } from "node:fs";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { writeAudit } from "./audit.js";
import { RESTORE_OUTCOME_PATH, type PendingRestoreOutcome } from "./boot-restore.js";
import { hasLiveUsableProviderCredentials } from "./fresh-check.js";
import { PENDING_RESTORE_JOURNAL_PATH, type ImportGoLiveResponse } from "./full-contracts.js";
import { emitImportEvent } from "./job-events.js";
import { notifyBackupJobEnded } from "./job-notice.js";
import type { ImportPlan } from "./planner.js";
import { formatGoLiveFailure } from "./progress.js";
import { getImport, listImportsByStatus, updateImportStatus } from "./registry.js";
import { goLive, type GoLiveDeps } from "./restore-golive.js";
import { armRestoreReconcileGate, whenRestoreReconcileSettled } from "./restore-reconcile-gate.js";
import {
  RESTORE_HOLD_MARKER_PATH,
  resolveRestoreRoots,
  resolveUnderRoot,
  type RestoreRootDirs,
} from "./restore-roots.js";
import { patchRestoreState, readRestoreState, unreleasedHold } from "./restore-state.js";

const log = getTaggedLogger("backup-restore");

export {
  armRestoreReconcileGate,
  scheduleRestoreReconcile,
  whenRestoreReconcileSettled,
} from "./restore-reconcile-gate.js";

/** What the reconcile starts after a restore; each has a live default, and tests pass their own. */
export interface ReconcileDeps {
  /** Re-attaches Fold to a restored Workspace bound at the source; resolves when indexing is queued. */
  attachWorkspaceFold: (workspaceId: string, subdir: string | null) => Promise<void>;
  /** Attaches Fold to restored Memory Spaces and queues their indexing. */
  attachMemorySpacesFold: (slugs: string[]) => Promise<void>;
  /** Starts a full chat search reindex. */
  reindexChatSearch: () => Promise<void>;
  /** A restored Workspace's source binding, or null when it had none. */
  workspaceFoldBinding: (workspaceId: string) => { foldProjectId: string | null; foldSubdir: string | null } | null;
  /** Whether Fold is configured on this instance at all. */
  foldConfigured: () => Promise<boolean>;
  /** Forgets the source's Fold projects on restored Workspaces and Memory Spaces, so the attach makes this instance's own. */
  forgetSourceFoldBindings: (targets: { workspaces: string[]; memorySpaces: string[] }) => Promise<void>;
}

const liveDeps: ReconcileDeps = {
  attachWorkspaceFold: async (workspaceId, subdir) => {
    const { foldAttach } = await import("../knowledge/fold-manager.js");
    // The row still names the source's Fold project, which does not exist on
    // this instance's Fold; the attach finds it missing and creates one here.
    // It was indexed on the source, so the restore indexes it again here.
    await foldAttach({ workspaceId, ...(subdir ? { subdir } : {}), initialIndex: true });
  },
  attachMemorySpacesFold: async (slugs) => {
    const { attachFoldToDiscoveredMemorySystems } = await import("../knowledge/memory-system-manage.js");
    await attachFoldToDiscoveredMemorySystems(slugs);
  },
  reindexChatSearch: async () => {
    const { triggerSearchIndexerFullReindex } = await import("../search/search-indexer.js");
    const result = await triggerSearchIndexerFullReindex();
    // Best-effort: an instance without the search indexer has nothing to
    // rebuild, and the indexer's own periodic pass catches up otherwise.
    if (!result.ok && !result.accepted && !result.alreadyRunning) {
      log.info(
        { evt: "restore-chat-reindex-not-started", error: result.error ?? "unknown" },
        "chat search reindex not started",
      );
    }
  },
  workspaceFoldBinding: (workspaceId) => {
    const row = getOrchestrationDb()
      .prepare("SELECT foldProjectId, foldSubdir FROM workspaces WHERE id = ?")
      .get(workspaceId) as { foldProjectId: string | null; foldSubdir: string | null } | undefined;
    return row ?? null;
  },
  foldConfigured: async () => {
    const { isFoldConfigured } = await import("../knowledge/fold-client.js");
    return isFoldConfigured();
  },
  forgetSourceFoldBindings: async ({ workspaces, memorySpaces }) => {
    const db = getOrchestrationDb();
    const workspace = db.prepare("UPDATE workspaces SET foldProjectId = NULL WHERE id = ?");
    for (const id of workspaces) {
      workspace.run(id);
    }
    const space = db.prepare(
      "UPDATE memory_systems SET fold_project = NULL, fold_project_id = NULL, fold_endpoint_url = NULL WHERE slug = ?",
    );
    for (const slug of memorySpaces) {
      space.run(slug);
    }
  },
};

/**
 * What the operator and the asking chat read of an import a restart cut short. `mergeDirWithUndo` (`apply-fs.ts`) moves
 * a folder aside before it adds to it, and the copy it moved is removed only once the import is saved.
 */
export const INTERRUPTED_IMPORT_MESSAGE =
  "A restart interrupted this import before it finished. Files it had already written are still in place, " +
  "and a folder it was adding to may be incomplete. Look next to it for a folder of the same name ending in " +
  '".preimport-" and a short code: that one holds files from before the import. ' +
  "Compare the two before you remove either or import again.";

/** Settles imports whose background work a restart cut short. */
export function settleInterruptedImports(): number {
  const interrupted = listImportsByStatus(["previewing", "applying"]);
  for (const rec of interrupted) {
    if (rec.status === "previewing") {
      updateImportStatus(rec.id, "staged", { error: "A restart interrupted the preview; preview again." });
      patchRestoreState(rec.id, { phase: "checking", preview: null });
      emitImportEvent({ kind: "settled", importId: rec.id, status: "staged", phase: "checking" });
    } else {
      // The transaction rolled back with the process, but files written
      // outside it may remain, which is what needs_attention says.
      updateImportStatus(rec.id, "needs_attention", { error: INTERRUPTED_IMPORT_MESSAGE });
      patchRestoreState(rec.id, { phase: "done" });
      writeAudit("system", "import.needs_attention", rec.id, { error: "interrupted by a restart" });
      emitImportEvent({ kind: "settled", importId: rec.id, status: "needs_attention", phase: "done" });
      void notifyBackupJobEnded({ kind: "import", id: rec.id, outcome: "needs_attention" });
    }
  }
  return interrupted.length;
}

function readOutcome(roots: RestoreRootDirs): { path: string; outcome: PendingRestoreOutcome } | null {
  const path = resolveUnderRoot(roots.state, RESTORE_OUTCOME_PATH);
  if (!existsSync(path)) {
    return null;
  }
  try {
    return { path, outcome: JSON.parse(readFileSync(path, "utf-8")) as PendingRestoreOutcome };
  } catch {
    rmSync(path, { force: true });
    return null;
  }
}

/** The restored Workspaces and Memory Spaces of an import, from the plan it applied. */
export function restoredFoldTargets(resolutionJson: string | null): { workspaces: string[]; memorySpaces: string[] } {
  if (!resolutionJson) {
    return { workspaces: [], memorySpaces: [] };
  }
  let plan: Partial<ImportPlan>;
  try {
    plan = JSON.parse(resolutionJson) as Partial<ImportPlan>;
  } catch {
    return { workspaces: [], memorySpaces: [] };
  }
  const written = (plan.entities ?? []).filter(
    (entity) => entity.operation === "create" || entity.operation === "overwrite",
  );
  return {
    workspaces: written.filter((entity) => entity.type === "workspace").map((entity) => entity.targetId),
    memorySpaces: written.filter((entity) => entity.type === "memorySystem").map((entity) => entity.targetId),
  };
}

/** The import the hold marker names, or null when there is no marker or it names none. */
function holdMarkerImportId(roots: RestoreRootDirs): string | null {
  try {
    const marker = JSON.parse(readFileSync(resolveUnderRoot(roots.state, RESTORE_HOLD_MARKER_PATH), "utf-8")) as {
      importId?: unknown;
    };
    return typeof marker?.importId === "string" && marker.importId ? marker.importId : null;
  } catch {
    return null;
  }
}

/**
 * Removes a hold marker no unreleased hold owns. The marker keeps every
 * channel and hosted app down until Go live removes it, so one left by a
 * failure or a crash between writing it and recording the restore's outcome
 * would keep them down for good. It names its import: the marker stays while
 * that import's hold waits for Go live, or while a journal is still pending
 * (the next boot finishes it), and goes otherwise. An import whose restart
 * finished without recording an outcome is marked needs_attention first, so
 * Go live can release it.
 */
export function settleHoldMarker(roots: RestoreRootDirs = resolveRestoreRoots()): void {
  const markerPath = resolveUnderRoot(roots.state, RESTORE_HOLD_MARKER_PATH);
  if (!existsSync(markerPath) || existsSync(resolveUnderRoot(roots.state, PENDING_RESTORE_JOURNAL_PATH))) {
    return;
  }
  const importId = holdMarkerImportId(roots);
  let rec = importId ? getImport(importId) : null;
  if (rec?.status === "awaiting_restart" && unreleasedHold(rec)) {
    updateImportStatus(rec.id, "needs_attention", {
      error: "Arc restarted, but the restore's outcome was not recorded. Check what came across, then go live.",
    });
    patchRestoreState(rec.id, { phase: "done", outcomeUnknown: true });
    writeAudit("system", "import.needs_attention", rec.id, { stage: "boot", error: "outcome not recorded" });
    emitImportEvent({ kind: "settled", importId: rec.id, status: "needs_attention", phase: "done" });
    void notifyBackupJobEnded({ kind: "import", id: rec.id, outcome: "needs_attention" });
    rec = getImport(rec.id);
  }
  if (!rec || !unreleasedHold(rec)) {
    rmSync(markerPath, { force: true });
    log.warn({ evt: "restore-hold-marker-cleared", importId }, "removed a hold marker no unreleased hold owns");
  }
}

/**
 * Records the boot step's outcome on its import, then starts the rebuilds in
 * the background, and removes a hold marker nothing owns. Best-effort:
 * nothing here may fail a boot.
 */
export async function reconcileRestoreAfterBoot(
  deps: Partial<ReconcileDeps> = {},
  roots: RestoreRootDirs = resolveRestoreRoots(),
): Promise<{ importId: string; rebuilds: Promise<void> } | null> {
  const releaseGate = armRestoreReconcileGate();
  try {
    settleInterruptedImports();
    try {
      return await reconcileOutcome(deps, roots);
    } finally {
      try {
        settleHoldMarker(roots);
      } catch (error) {
        log.warn(
          { evt: "restore-hold-marker-settle-failed", error: String(error) },
          "could not settle the hold marker",
        );
      }
    }
  } finally {
    releaseGate();
  }
}

/**
 * Post-sidecar boot entry point: waits for any queued or running boot
 * reconcile pass to settle, then runs pending one-shot auto Go live.
 */
export async function runBootAutoGoLive(
  deps: Partial<GoLiveDeps> = {},
  options: { goLiveFn?: typeof goLive; now?: () => Date } = {},
): Promise<Array<{ importId: string; result: ImportGoLiveResponse }>> {
  await whenRestoreReconcileSettled();
  return runPendingAutoGoLive(deps, options);
}

/**
 * Runs Go live once for any cleanly applied full restore whose `autoGoLive`
 * marker was set by an agent's verified one-yes `import_apply`. Invoked after
 * `startGatewaySidecars` with the gateway's own `startChannels` so it uses the
 * exact same Go live path as `backup.import.golive`. Never runs on
 * `needs_attention`, failed, merged, or page-applied imports.
 */
export async function runPendingAutoGoLive(
  deps: Partial<GoLiveDeps> = {},
  options: { goLiveFn?: typeof goLive; now?: () => Date; hasUsableProviders?: () => Promise<boolean> } = {},
): Promise<Array<{ importId: string; result: ImportGoLiveResponse }>> {
  const runGoLive = options.goLiveFn ?? goLive;
  const checkProviders = options.hasUsableProviders ?? hasLiveUsableProviderCredentials;
  const ran: Array<{ importId: string; result: ImportGoLiveResponse }> = [];
  for (const rec of listImportsByStatus(["applied"])) {
    const state = readRestoreState(rec);
    if (!state.autoGoLive || !state.hold || state.hold.releasedAt) {
      continue;
    }
    const { actor } = state.autoGoLive;
    // Clear one-shot before calling goLive so a restart or error cannot fire it twice.
    patchRestoreState(rec.id, { autoGoLive: null });
    const hasProviders = await checkProviders().catch(() => false);
    const noProviderHint = hasProviders ? "" : " Connect an AI provider to continue in this chat.";
    try {
      const result = await runGoLive(rec.id, actor, deps, options.now);
      ran.push({ importId: rec.id, result });
      if (result.failed.length > 0) {
        const failedSummary = result.failed.map(formatGoLiveFailure).join("; ");
        const refreshed = getImport(rec.id);
        const stillHeld = Boolean(refreshed && unreleasedHold(refreshed));
        await notifyBackupJobEnded({
          kind: "import",
          id: rec.id,
          outcome: "needs_attention",
          error: `Go live could not switch on everything: ${failedSummary}`,
          detail:
            (stillHeld
              ? `Go live only partly succeeded (${failedSummary}), and some restored channels or automations are still held off. Check backup_status and tell the operator.`
              : `Go live only partly succeeded (${failedSummary}). Check backup_status and tell the operator which items still need attention.`) +
            noProviderHint,
          transcriptOnly: !hasProviders,
        });
      } else {
        await notifyBackupJobEnded({
          kind: "import",
          id: rec.id,
          outcome: "completed",
          detail:
            (result.restarting
              ? "Go live succeeded; a follow-up restart was triggered to finish loading restored extensions."
              : "Go live succeeded: restored channels and automations are now active.") + noProviderHint,
          transcriptOnly: !hasProviders,
        });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log.warn(
        { evt: "restore-auto-golive-failed", importId: rec.id, error: reason },
        "auto go-live after full restore failed",
      );
      updateImportStatus(rec.id, "applied", { error: `Go live failed: ${reason}` });
      await notifyBackupJobEnded({
        kind: "import",
        id: rec.id,
        outcome: "failed",
        error: `Go live failed: ${reason}`,
        detail:
          "The backup applied, but automatic Go live failed so restored channels and automations are still held off. Check backup_status for the error and tell the operator so they can resolve it and finish Go live." +
          noProviderHint,
        transcriptOnly: !hasProviders,
      });
    }
  }
  return ran;
}

async function reconcileOutcome(
  deps: Partial<ReconcileDeps>,
  roots: RestoreRootDirs,
): Promise<{ importId: string; rebuilds: Promise<void> } | null> {
  const found = readOutcome(roots);
  if (!found) {
    return null;
  }
  const { path, outcome } = found;
  // A journal too damaged to read names no import; the marker still does.
  const importId = outcome.importId || (outcome.refused ? holdMarkerImportId(roots) : null);
  const rec = importId ? getImport(importId) : null;
  rmSync(path, { force: true });
  if (!rec) {
    log.warn({ evt: "restore-outcome-orphan", importId: outcome.importId }, "restore outcome names no import");
    return null;
  }
  if (outcome.refused) {
    // Nothing was put in place, so nothing is waiting for Go live.
    rmSync(resolveUnderRoot(roots.state, RESTORE_HOLD_MARKER_PATH), { force: true });
    updateImportStatus(rec.id, "failed", { error: outcome.detail ?? `The restore was refused (${outcome.refused}).` });
    patchRestoreState(rec.id, { phase: "done" });
    writeAudit("system", "import.failed", rec.id, { stage: "boot", refused: outcome.refused, detail: outcome.detail });
    emitImportEvent({ kind: "settled", importId: rec.id, status: "failed", phase: "done" });
    await notifyBackupJobEnded({ kind: "import", id: rec.id, outcome: "failed" });
    return { importId: rec.id, rebuilds: Promise.resolve() };
  }
  if (outcome.ok) {
    updateImportStatus(rec.id, "applied", { error: null });
    writeAudit("system", "import.apply", rec.id, {
      stage: "boot",
      clearedMigrations: outcome.clearedMigrations,
    });
  } else {
    const failed = outcome.failedSteps.map((step) => `${step.kind} #${step.index}: ${step.error}`).join("; ");
    updateImportStatus(rec.id, "needs_attention", {
      error: `Some of the restore could not be put in place: ${failed}`,
    });
    writeAudit("system", "import.needs_attention", rec.id, { stage: "boot", failedSteps: outcome.failedSteps });
  }
  patchRestoreState(rec.id, { phase: "reconciling", ...(outcome.ok ? {} : { someStepsFailed: true as const }) });
  emitImportEvent({
    kind: "settled",
    importId: rec.id,
    status: outcome.ok ? "applied" : "needs_attention",
    phase: "reconciling",
  });
  const stateBeforeNotice = readRestoreState(rec);
  const deferNoticeForAutoGoLive =
    outcome.ok && Boolean(stateBeforeNotice.autoGoLive && stateBeforeNotice.hold && !stateBeforeNotice.hold.releasedAt);
  if (!deferNoticeForAutoGoLive) {
    await notifyBackupJobEnded({
      kind: "import",
      id: rec.id,
      outcome: outcome.ok ? "completed" : "needs_attention",
    });
  }
  const rebuilds = startRebuilds(rec.id, rec.resolutionJson, { ...liveDeps, ...deps });
  return { importId: rec.id, rebuilds };
}

async function startRebuilds(importId: string, resolutionJson: string | null, deps: ReconcileDeps): Promise<void> {
  const problems: string[] = [];
  const targets = restoredFoldTargets(resolutionJson);
  let attached = 0;
  try {
    // Which Workspaces were bound at the source, read before the source's ids
    // are forgotten; forgotten whether or not this instance has Fold yet.
    const bound = targets.workspaces.flatMap((workspaceId) => {
      const binding = deps.workspaceFoldBinding(workspaceId);
      return binding?.foldProjectId ? [{ workspaceId, subdir: binding.foldSubdir }] : [];
    });
    await deps.forgetSourceFoldBindings({
      workspaces: bound.map((item) => item.workspaceId),
      memorySpaces: targets.memorySpaces,
    });
    if (await deps.foldConfigured()) {
      for (const { workspaceId, subdir } of bound) {
        try {
          await deps.attachWorkspaceFold(workspaceId, subdir);
          attached++;
        } catch (error) {
          problems.push(`Workspace ${workspaceId}: ${String(error)}`);
        }
      }
      if (targets.memorySpaces.length > 0) {
        try {
          await deps.attachMemorySpacesFold(targets.memorySpaces);
          attached += targets.memorySpaces.length;
        } catch (error) {
          problems.push(`Memory Spaces: ${String(error)}`);
        }
      }
    }
  } catch (error) {
    problems.push(`Fold: ${String(error)}`);
  }
  try {
    await deps.reindexChatSearch();
  } catch (error) {
    problems.push(`chat search: ${String(error)}`);
  }
  if (problems.length > 0) {
    log.warn(
      { evt: "restore-rebuild-problems", importId, problems: problems.join(" | ") },
      "restore rebuilds started with problems",
    );
  }
  patchRestoreState(importId, (state) => ({
    ...state,
    phase: "done",
    checklist: state.checklist.map((item) =>
      item.kind === "reindexing"
        ? {
            ...item,
            // Started, not finished: Fold and the chat index run for hours on a
            // large instance and report their own progress.
            done: problems.length === 0,
            detail:
              problems.length === 0
                ? `Indexing started for ${attached} Fold project(s) and chat search; it runs in the background.`
                : `Indexing could not start everywhere: ${problems.join("; ")}`,
          }
        : item,
    ),
  }));
}
