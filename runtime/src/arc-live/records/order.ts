/**
 * The order and the identity of parsed records: a pure decision over parsed
 * lists, so it is tested without a checkout.
 */

import type { ParsedRecord } from "./parse.js";

/** Newest first; a record with no date after every dated one; then by id. */
export function byDateThenId(left: ParsedRecord, right: ParsedRecord): number {
  if (left.date !== right.date) {
    return left.date === null ? 1 : right.date === null ? -1 : right.date.localeCompare(left.date);
  }
  return left.id.localeCompare(right.id);
}

/** Whether `record` is dated and newer than `other`: a dated record beats an undated one. */
function newerThan(record: ParsedRecord, other: ParsedRecord): boolean {
  return record.date !== null && (other.date === null || record.date > other.date);
}

/**
 * One record to an id, so the same id filed twice (a copy in another division, a renamed file) is not listed
 * twice and cannot crowd out others: the newest by date, and of equals the first found (the walk reads divisions,
 * then folders, then names, each in sorted order).
 */
export function dedupeById(records: readonly ParsedRecord[]): ParsedRecord[] {
  const byId = new Map<string, ParsedRecord>();
  for (const record of records) {
    const kept = byId.get(record.id);
    if (!kept || newerThan(record, kept)) {
      byId.set(record.id, record);
    }
  }
  return [...byId.values()];
}
