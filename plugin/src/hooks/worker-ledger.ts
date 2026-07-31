import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import {
  markWorkerEndedFromHook,
  pruneOldTerminalWorkerRuns,
  reapStaleWorkerRuns,
  resumeWorkerSessionForActiveClaim,
} from "../worker-ledger.js";

const PRUNED = Symbol.for("easy.workerLedger.pruned");

export function installWorkerLedgerHooks(api: OpenClawPluginApi): void {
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
  });

  if ((globalThis as any)[PRUNED]) return;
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
  // gateway process and can never progress again -- terminalise them so they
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
