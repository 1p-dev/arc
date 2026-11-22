/**
 * A harness's notices, a usage or rate limit, read where its definition says it puts them (`acp.notices`), so its turn
 * writes each as Arc's own typed entry, the way Arc's own chats show a limit (`sessions/system-entry.ts`). Shared code:
 * nothing here names a harness. Frank (22 Nov): "are we showing system messages from harnesses (they have occasional
 * system messages like limits and things like that)".
 *
 * Read from the harness's structured record, never from its words: a failure's kind field before its message, which
 * is English and the harness's own.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import type { AcpHarnessNotice } from "../runtime/types.js";

type Fields = Record<string, unknown>;
type Notices = HarnessDefinition["acp"]["notices"];

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A usage limit's record (`{ status, resetsAt?, rateLimitType?, utilization? }`) as a notice; none while allowed. */
function limitNotice(record: unknown): AcpHarnessNotice | undefined {
  if (!isFields(record)) {
    return undefined;
  }
  const reached = record.status === "rejected";
  if (!reached && record.status !== "allowed_warning") {
    return undefined;
  }
  const resetsAt = finite(record.resetsAt);
  const utilization = finite(record.utilization);
  const limit = typeof record.rateLimitType === "string" && record.rateLimitType.trim() ? record.rateLimitType : "";
  return {
    kind: "usage-limit",
    reached,
    // The record says seconds; Arc's entries say milliseconds.
    ...(resetsAt !== undefined ? { resetsAt: resetsAt < 1e12 ? resetsAt * 1000 : resetsAt } : {}),
    ...(limit ? { limit: limit.slice(0, 64) } : {}),
    ...(utilization !== undefined && utilization >= 0 && utilization <= 1 ? { utilization } : {}),
  };
}

/** The notice a session update carries, by the harness's definition; none for any other update. */
export function readHarnessUpdateNotice(update: unknown, notices: Notices): AcpHarnessNotice | undefined {
  const key = notices?.limitRecord?.metaKey;
  if (!key || !isFields(update) || update.sessionUpdate !== "usage_update" || !isFields(update._meta)) {
    return undefined;
  }
  return limitNotice(update._meta[key]);
}

/** A failed request's JSON-RPC error data: kept by the connection as `rpcData` (`connection.ts`), or as it came. */
function failureData(error: unknown): Fields | undefined {
  if (!isFields(error)) {
    return undefined;
  }
  const cause = isFields(error.cause) ? error.cause.data : undefined;
  return [error.rpcData, error.data, cause].find(isFields);
}

/** The notice a failed prompt's error carries, by the harness's definition; none for any other failure. */
export function readHarnessFailureNotice(error: unknown, notices: Notices): AcpHarnessNotice | undefined {
  const data = failureData(error);
  if (!data || !notices) {
    return undefined;
  }
  // A limit's own record says more (reached, when it lifts) than the failure's kind.
  const recordKey = notices.limitRecord?.failureDataKey;
  const fromRecord = recordKey ? limitNotice(data[recordKey]) : undefined;
  if (fromRecord?.reached) {
    return { ...fromRecord, failure: true };
  }
  const named = notices.failureKind ? data[notices.failureKind.field] : undefined;
  const kind = typeof named === "string" ? notices.failureKind?.kinds[named] : undefined;
  if (!kind) {
    return undefined;
  }
  return kind === "usage-limit"
    ? { kind, reached: true, failure: true }
    : { kind, reached: true, failure: true, ...(fromRecord?.resetsAt ? { resetsAt: fromRecord.resetsAt } : {}) };
}

/** What the entry says, in the words Arc's own limit entries use; its data carries the facts for any other reader. */
export function harnessNoticeText(harnessName: string, notice: AcpHarnessNotice): string {
  const resets = notice.resetsAt ? `; it resets at ${new Date(notice.resetsAt).toISOString()}` : "";
  if (notice.kind === "rate-limit") {
    return `${harnessName} was rate limited${resets ? resets : ": too many requests just now"}.`;
  }
  if (notice.reached) {
    return `${harnessName} reached its usage limit${resets}.`;
  }
  const used = notice.utilization !== undefined ? ` (${Math.round(notice.utilization * 100)}% used)` : "";
  return `${harnessName} is close to its usage limit${used}${resets}.`;
}
