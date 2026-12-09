import type { JournalAppendContext } from "../journal/service.js";
import type { NewJournalEntry } from "../journal/store.js";
import {
  gatewayJournalWriteWakeDeps,
  notifyJournalWriteWaiters as notifyJournalWriteWaitersImpl,
  wakeSessionEndWaiters as wakeSessionEndWaitersImpl,
  wakeWaiters as wakeWaitersImpl,
  type WakeWaitersParams,
  type WakeWaitersResult,
} from "./wait-wakes.js";

/**
 * Lazy runtime boundary for named-wait wakes (`gateway/wait-wakes.ts`).
 *
 * Kept behind explicit async wrappers (matching `system-delivery.runtime.ts`)
 * so `journal/service.ts`, `gateway/session-end-notices.ts`, and
 * `infra/steady-block-profiler.ts` (S4) never pull session-input delivery or
 * the durable wake ledger into their static import graphs.
 */

export async function wakeWaiters(params: WakeWaitersParams): Promise<WakeWaitersResult> {
  return await wakeWaitersImpl(params);
}

export async function wakeSessionEndWaiters(
  params: Parameters<typeof wakeSessionEndWaitersImpl>[0],
): Promise<WakeWaitersResult> {
  return await wakeSessionEndWaitersImpl(params);
}

export async function notifyJournalWriteWaiters(
  entry: NewJournalEntry,
  written: { id: number; at: number },
  context?: JournalAppendContext,
): Promise<WakeWaitersResult> {
  return await notifyJournalWriteWaitersImpl(entry, written, gatewayJournalWriteWakeDeps(), context);
}
