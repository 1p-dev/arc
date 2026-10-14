import type { PlayerOnePluginApi } from "../../plugins/types.js";
import {
  markWorkerEndedFromHook,
  pruneOldTerminalWorkerRuns,
  reapStaleWorkerRuns,
  resumeWorkerSessionForActiveClaim,
} from "../store/worker-ledger.js";
import { releaseClaimsForTerminalWorker } from "./worker-terminal-release.js";

const PRUNED = Symbol.for("player-one.workerLedger.pruned");

export function installWorkerLedgerHooks(api: PlayerOnePluginApi): void {
  // The release wakes the coordinator, and a wake needs somewhere to deliver.
  // This hook is the ONLY caller that reaches the release without a session
  // input, and for two releases that made the wake a no-op: it returned at its
  // missing-deliver branch, before the delivery and before the auto-bump mark,
  // so the coordinator was told nothing and waited out the orchestrator's
  // stale-active path. The tool paths have always threaded this (see
  // `register-agent-tools.ts`); the hook now threads the same one.
  const deliverForWake = (params: Parameters<typeof api.runtime.sessionInput.deliver>[0]) =>
    api.runtime.sessionInput.deliver(params);

  api.on("before_model_resolve", (_event, ctx) => {
    try {
      resumeWorkerSessionForActiveClaim({ workerSessionKey: ctx.sessionKey });
    } catch (err) {
      api.logger.warn(`worker-ledger: worker resume update failed: ${(err as Error)?.message ?? err}`);
    }
  });

  api.on("subagent_ended", (event: any) => {
    try {
      markWorkerEndedFromHook(event);
    } catch (err) {
      api.logger.warn(`worker-ledger: subagent_ended update failed: ${(err as Error)?.message ?? err}`);
    }
    // #502: the ledger now has the terminal verdict, so the job layer consumes
    // it immediately instead of leaving the claim for the fifteen-minute sweep
    // to mislabel. Ordered after the ledger write and guarded separately: the
    // release READS the row that call just made, and a release failure must
    // not cost the ledger its record.
    void releaseClaimsForTerminalWorker({
      workerSessionKey: event?.targetSessionKey,
      hookOutcome: event?.outcome,
      hookError: event?.error ?? event?.reason,
      deliver: deliverForWake,
    }).catch((err) => {
      api.logger.warn(`worker-ledger: task claim release failed: ${(err as Error)?.message ?? err}`);
    });
  });

  if ((globalThis as any)[PRUNED]) {
    return;
  }
  (globalThis as any)[PRUNED] = true;
  try {
    const result = pruneOldTerminalWorkerRuns(90);
    if (result.deleted > 0) {
      api.logger.info(`worker-ledger: pruned ${result.deleted} terminal rows older than ${result.cutoff}`);
    }
  } catch (err) {
    api.logger.warn(`worker-ledger: prune failed: ${(err as Error)?.message ?? err}`);
  }
  // Startup reap (#112): rows still spawning/running belong to the previous
  // runtime process and can never progress again -- terminalise them so they
  // stop re-surfacing as phantom-active workers after every restart.
  try {
    const reap = reapStaleWorkerRuns();
    if (reap.reaped > 0) {
      api.logger.info(`worker-ledger: reaped ${reap.reaped} phantom-active row(s) from a previous gateway process`);
    }
  } catch (err) {
    api.logger.warn(`worker-ledger: startup reap failed: ${(err as Error)?.message ?? err}`);
  }
}
