// Event-driven waiting for `backup_status({ wait: { id, waitFor, timeoutSeconds } })`.
//
// Listens to existing prepared-set events (for exports), import lifecycle
// events and the import background job's settled promise (for imports). Never
// polls the disk or runs a timer loop; deadlines go through `withTimeout`
// (`infra/timeout.ts`).

import { TimeoutError, withTimeout } from "../infra/timeout.js";
import type { ExportPhase, ImportPhase, ImportStatusV7 } from "./full-contracts.js";
import type { hasBackgroundWork, settledBackgroundWork } from "./import-background.js";
import { subscribeImportEvents, type ImportJobEvent } from "./job-events.js";
import { preparedSetProgressSnapshot, subscribePreparedSet, type PreparedSetEvent } from "./prepared-set.js";
import { isExportEnded, isImportEnded } from "./progress.js";
import { getExport, getImport, type ExportStatus } from "./registry.js";
import { readRestoreState } from "./restore-state.js";

export type BackupWaitMode = "next" | "done";

export interface BackupWaitRequest {
  id: string;
  waitFor: BackupWaitMode;
  timeoutMs: number;
}

export interface BackupWaitOutcome {
  kind: "export" | "import";
  timedOut: boolean;
  discarded: boolean;
}

export interface WaitBackupJobDeps {
  getExport: typeof getExport;
  getImport: typeof getImport;
  exportPhase: (exportId: string) => ExportPhase | null;
  importPhase: (importId: string) => ImportPhase | null;
  subscribeExport: typeof subscribePreparedSet;
  subscribeImport: typeof subscribeImportEvents;
  hasImportWork?: typeof hasBackgroundWork;
  settledImportWork?: typeof settledBackgroundWork;
}

const defaultDeps: WaitBackupJobDeps = {
  getExport,
  getImport,
  exportPhase: (exportId) => preparedSetProgressSnapshot(exportId)?.phase ?? null,
  importPhase: (importId) => {
    const rec = getImport(importId);
    return rec ? readRestoreState(rec).phase : null;
  },
  subscribeExport: subscribePreparedSet,
  subscribeImport: subscribeImportEvents,
};

function exportPhaseOf(status: ExportStatus, phase: ExportPhase | null): ExportPhase {
  if (status === "failed") {
    return "failed";
  }
  if (phase) {
    return phase;
  }
  return status === "building" ? "packing" : "done";
}

function waitOnExport(
  id: string,
  waitFor: BackupWaitMode,
  timeoutMs: number,
  deps: WaitBackupJobDeps,
): Promise<BackupWaitOutcome> {
  return new Promise<BackupWaitOutcome>((resolveWait, rejectWait) => {
    let settled = false;
    let unsub: (() => void) | null = null;
    let trigger: ((outcome: BackupWaitOutcome) => void) | null = null;
    const finish = (outcome: BackupWaitOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      unsub?.();
      unsub = null;
      trigger?.(outcome);
    };

    let initialPhase: ExportPhase | null = null;
    const onEvent = (event: PreparedSetEvent): void => {
      if (event.exportId !== id) {
        return;
      }
      if (event.kind === "complete" || event.kind === "failed" || event.kind === "discarded") {
        finish({ kind: "export", timedOut: false, discarded: event.kind === "discarded" });
        return;
      }
      if (waitFor === "next" && event.kind === "phaseChanged" && event.phase !== initialPhase) {
        finish({ kind: "export", timedOut: false, discarded: false });
      }
    };

    // Subscribe BEFORE reading initial state so a transition cannot slip in between.
    unsub = deps.subscribeExport(onEvent);
    const initial = deps.getExport(id);
    if (!initial) {
      unsub();
      resolveWait({ kind: "export", timedOut: false, discarded: true });
      return;
    }
    initialPhase = exportPhaseOf(initial.status, deps.exportPhase(id));
    if (isExportEnded(initial.status)) {
      unsub();
      resolveWait({ kind: "export", timedOut: false, discarded: false });
      return;
    }

    void withTimeout(
      (signal) =>
        new Promise<BackupWaitOutcome>((resolve, reject) => {
          if (settled) {
            return;
          }
          trigger = resolve;
          const onAbort = (): void => {
            unsub?.();
            unsub = null;
            reject(signal.reason);
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          // Re-check once after arming trigger in case an event landed synchronously.
          const nowRec = deps.getExport(id);
          if (!nowRec) {
            finish({ kind: "export", timedOut: false, discarded: true });
          } else if (isExportEnded(nowRec.status)) {
            finish({ kind: "export", timedOut: false, discarded: false });
          } else if (waitFor === "next" && exportPhaseOf(nowRec.status, deps.exportPhase(id)) !== initialPhase) {
            finish({ kind: "export", timedOut: false, discarded: false });
          }
        }),
      { timeoutMs, label: "backup_status wait" },
    ).then(
      (outcome) => {
        unsub?.();
        resolveWait(outcome);
      },
      (err: unknown) => {
        unsub?.();
        if (TimeoutError.is(err)) {
          resolveWait({ kind: "export", timedOut: true, discarded: false });
          return;
        }
        rejectWait(err);
      },
    );
  });
}

function waitOnImport(
  id: string,
  waitFor: BackupWaitMode,
  timeoutMs: number,
  deps: WaitBackupJobDeps,
): Promise<BackupWaitOutcome> {
  return new Promise<BackupWaitOutcome>((resolveWait, rejectWait) => {
    let settled = false;
    let unsub: (() => void) | null = null;
    let trigger: ((outcome: BackupWaitOutcome) => void) | null = null;
    const finish = (outcome: BackupWaitOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      unsub?.();
      unsub = null;
      trigger?.(outcome);
    };

    let initialStatus: ImportStatusV7 | null = null;
    let initialPhase: ImportPhase | null = null;

    const evaluateCurrent = (): void => {
      const rec = deps.getImport(id);
      if (!rec) {
        finish({ kind: "import", timedOut: false, discarded: true });
        return;
      }
      if (isImportEnded(rec.status)) {
        finish({ kind: "import", timedOut: false, discarded: rec.status === "cancelled" });
        return;
      }
      const phase = deps.importPhase(id);
      if (waitFor === "next" && (rec.status !== initialStatus || (phase !== null && phase !== initialPhase))) {
        finish({ kind: "import", timedOut: false, discarded: false });
      }
    };

    const onEvent = (event: ImportJobEvent): void => {
      if (event.importId !== id) {
        return;
      }
      if (event.kind === "discarded") {
        finish({ kind: "import", timedOut: false, discarded: true });
        return;
      }
      if (event.kind === "settled" || event.kind === "phaseChanged") {
        if (isImportEnded(event.status)) {
          finish({ kind: "import", timedOut: false, discarded: event.status === "cancelled" });
          return;
        }
        if (waitFor === "next" && (event.status !== initialStatus || event.phase !== initialPhase)) {
          finish({ kind: "import", timedOut: false, discarded: false });
        }
      }
    };

    // Subscribe BEFORE reading initial state so a transition cannot slip in between.
    unsub = deps.subscribeImport(onEvent);
    const initial = deps.getImport(id);
    if (!initial) {
      unsub();
      resolveWait({ kind: "import", timedOut: false, discarded: true });
      return;
    }
    initialStatus = initial.status;
    initialPhase = deps.importPhase(id);
    if (isImportEnded(initial.status)) {
      unsub();
      resolveWait({ kind: "import", timedOut: false, discarded: initial.status === "cancelled" });
      return;
    }

    void withTimeout(
      (signal) =>
        new Promise<BackupWaitOutcome>((resolve, reject) => {
          if (settled) {
            return;
          }
          trigger = resolve;
          const onAbort = (): void => {
            unsub?.();
            unsub = null;
            reject(signal.reason);
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          // Also wake when the active background preview/apply promise settles.
          if (deps.hasImportWork && deps.settledImportWork) {
            if (deps.hasImportWork(id)) {
              void deps.settledImportWork(id).finally(() => {
                if (!settled) {
                  evaluateCurrent();
                }
              });
            }
          } else {
            void import("./import-background.js")
              .then((mod) => {
                if (settled || !mod.hasBackgroundWork?.(id)) {
                  return;
                }
                void mod.settledBackgroundWork?.(id).finally(() => {
                  if (!settled) {
                    evaluateCurrent();
                  }
                });
              })
              .catch(() => undefined);
          }
          evaluateCurrent();
        }),
      { timeoutMs, label: "backup_status wait" },
    ).then(
      (outcome) => {
        unsub?.();
        resolveWait(outcome);
      },
      (err: unknown) => {
        unsub?.();
        if (TimeoutError.is(err)) {
          resolveWait({ kind: "import", timedOut: true, discarded: false });
          return;
        }
        rejectWait(err);
      },
    );
  });
}

/**
 * Waits for an export or import to change phase (`next`), end (`done`), or hit
 * `timeoutMs`. Returns null when `id` is neither a known export nor a known
 * import. Never polls disk.
 */
export async function waitForBackupJob(
  request: BackupWaitRequest,
  overrides: Partial<WaitBackupJobDeps> = {},
): Promise<BackupWaitOutcome | null> {
  const deps: WaitBackupJobDeps = { ...defaultDeps, ...overrides };
  if (deps.getImport(request.id)) {
    return await waitOnImport(request.id, request.waitFor, request.timeoutMs, deps);
  }
  if (deps.getExport(request.id)) {
    return await waitOnExport(request.id, request.waitFor, request.timeoutMs, deps);
  }
  return null;
}
