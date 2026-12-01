import type { ContextEngine, ContextEngineRuntimeContext } from "../../../context-engine/types.js";
import { runContextEngineMaintenance } from "../context-engine-maintenance.js";
import { log } from "../logger.js";
import { COMPACT_ONLY_TRIGGER, type CompactOnlyOutcome, type CompactOnlyRunRequest } from "./compact-only.js";
import type { CompactionCacheCallCheckpoint } from "./compaction-cache-call-seam.js";

/**
 * Stores the summary a run that only compacts made (run/compact-only.ts),
 * inside the run, so nothing reaches the session between the call and the
 * write. The managed path writes it as it writes an in-turn checkpoint: the
 * safeguard takes the summary and the first kept entry, no compactor is
 * called, and the episode's entries, `requested` first, go under the service's
 * own episode id. Nothing of the episode was written before the call: a new
 * compaction status entry would have dropped an earlier one from the request
 * (compaction-service.ts, `latchCompactionRequest`).
 */
export async function storeCompactOnlyCheckpoint(params: {
  contextEngine: ContextEngine;
  /** The run's compaction context (buildEmbeddedCompactionRuntimeContext). */
  runtimeContext: ContextEngineRuntimeContext;
  request: CompactOnlyRunRequest;
  checkpoint: CompactionCacheCallCheckpoint;
  runId: string;
  sessionId: string;
  sessionKey?: string;
  sessionFile: string;
  tokenBudget: number;
}): Promise<CompactOnlyOutcome> {
  const runtimeContext: ContextEngineRuntimeContext = {
    ...params.runtimeContext,
    runId: params.runId,
    trigger: COMPACT_ONLY_TRIGGER,
    operationId: params.request.operationId,
    requestSource: params.request.requestSource,
    ...(params.request.requestedBy ? { requestedBy: params.request.requestedBy } : {}),
    ...(params.request.autoCause ? { autoCause: params.request.autoCause } : {}),
    ...(params.request.confirmedPins?.length ? { confirmedPins: params.request.confirmedPins } : {}),
    cacheCallCheckpoint: params.checkpoint,
  };
  try {
    const result = await params.contextEngine.compact({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      sessionFile: params.sessionFile,
      tokenBudget: params.tokenBudget,
      force: true,
      compactionTarget: "budget",
      runtimeContext,
    });
    if (!result.ok || !result.compacted) {
      const why = result.reason ?? (result.ok ? "nothing" : "failed");
      log.warn(`evt=compact_only_not_stored runId=${params.runId} reason=${why}`);
      return { compacted: false, reason: "not_stored", detail: why };
    }
    await runContextEngineMaintenance({
      contextEngine: params.contextEngine,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      sessionFile: params.sessionFile,
      reason: "compaction",
      runtimeContext,
    });
    const tokensAfter = result.result?.tokensAfter; // secret-scan-ok -- token count
    return {
      compacted: true,
      ...(tokensAfter !== undefined ? { tokensAfter } : {}),
      ...(params.checkpoint.usage ? { usage: params.checkpoint.usage } : {}),
    };
  } catch (error) {
    log.warn(
      `evt=compact_only_not_stored runId=${params.runId} error=${error instanceof Error ? error.name : typeof error}`,
    );
    return { compacted: false, reason: "not_stored", detail: "threw" };
  }
}
