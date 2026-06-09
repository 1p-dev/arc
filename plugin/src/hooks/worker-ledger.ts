import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import { markWorkerEndedFromHook, pruneOldTerminalWorkerRuns } from "../worker-ledger.js";

const PRUNED = Symbol.for("easy.workerLedger.pruned");

export function installWorkerLedgerHooks(api: OpenClawPluginApi): void {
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
}
