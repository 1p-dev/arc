/**
 * Which system entries leave a failed message's card where it was: those that start no work, and those the card's own
 * runs wrote about themselves. Everything else means that the chat has gone on.
 */

import type { SystemEntryMeta, SystemEntryType } from "../../sessions/system-entry.js";

/** Passive, non-turn, non-failure notices that do not start new work or supersede the failed turn. */
const PASSIVE_NOTICE_TYPES: ReadonlySet<SystemEntryType> = new Set([
  "system-events",
  "agent-turn-context",
  "pinned-files",
  "context-notice",
  "model-fallback",
  "account-failover",
  "usage-notice",
  "mode-change",
  "harness-model",
  "panel-event",
  "card-edit",
  "sidekick-mode-changed",
  "resource-pressure",
]);

/** How a run says that it failed (`system-entry-classify.ts`). */
const FAILURE_NOTICE_TYPES: ReadonlySet<SystemEntryType> = new Set([
  "api-error",
  "rate-limit",
  "usage-limit",
  "overloaded",
  "billing",
  "auth",
  "timeout",
  "context-overflow",
  "transport",
  "run-incomplete",
  "gateway-restart",
]);

/** A notice that starts no work, whoever's turn it stands beside. Arc's memory reminder comes with any turn. */
export function isPassiveNotice({ type, data }: SystemEntryMeta): boolean {
  return PASSIVE_NOTICE_TYPES.has(type) || (type === "system-notice" && data?.source === "memory-reminder");
}

export function isFailureNotice({ type }: SystemEntryMeta): boolean {
  return FAILURE_NOTICE_TYPES.has(type);
}

/** A line about how a summary is going. The summary itself is an entry of its own in the transcript. */
export function isSummaryStatus({ type }: SystemEntryMeta): boolean {
  return type === "compaction";
}

/** What a run writes about itself: its failure, and how its summary is going. */
export function isOwnRunNotice(meta: SystemEntryMeta, runIds: ReadonlySet<string>): boolean {
  const runId = meta.data?.runId;
  return typeof runId === "string" && runIds.has(runId) && (isFailureNotice(meta) || isSummaryStatus(meta));
}
