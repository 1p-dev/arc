import { REFUSALS, type Receipt } from "./contract.js";
import type { SetRow, TransferStore } from "./store.js";

export function parseReceipt(bytes: Buffer, row: SetRow): Receipt | null {
  try {
    const value = JSON.parse(bytes.toString("utf8")) as Receipt;
    if (
      value?.v !== 1 ||
      value.setId !== row.setId ||
      value.manifestSha256 !== row.offer.manifestSha256 ||
      !Array.isArray(value.files) ||
      value.files.length !== row.offer.fileCount
    ) {
      return null;
    }
    const seen = new Set<number>();
    for (const file of value.files) {
      if (
        !file ||
        !Number.isSafeInteger(file.index) ||
        file.index < 0 ||
        file.index >= row.offer.fileCount ||
        seen.has(file.index)
      ) {
        return null;
      }
      seen.add(file.index);
      if (file.ok === true) {
        if (file.outcome !== "received" && file.outcome !== "skipped_identical") {
          return null;
        }
      } else if (file.ok !== false || !REFUSALS.includes(file.reason)) {
        return null;
      }
    }
    return value;
  } catch {
    return null;
  }
}

export async function applyReceipt(
  store: TransferStore,
  receipt: Receipt,
): Promise<"arrived" | "failed" | "recovered" | null> {
  let event: "arrived" | "failed" | "recovered" | null = null;
  await store.change(receipt.setId, (row, files) => {
    if (row.direction !== "outbound" || row.state === "cancelled" || row.state === "revoked") {
      return false;
    }
    let changed = row.receiptState !== "confirmed";
    for (const outcome of receipt.files) {
      const file = files[outcome.index];
      if (!file || file.state === "arrived") {
        continue;
      }
      if (outcome.ok) {
        file.state = "arrived";
        file.bytesDone = file.length;
        file.outcome = outcome.outcome;
        delete file.reason;
        changed = true;
      } else if (file.state !== "failed") {
        file.state = "failed";
        file.reason = outcome.reason;
        changed = true;
      }
    }
    if (!changed) {
      return false;
    }
    const state = files.every((f) => f.state === "arrived") ? "arrived" : "failed";
    event = state === "arrived" && row.state === "failed" ? "recovered" : state;
    row.state = state;
    if (state === "arrived") {
      delete row.failure;
    }
    row.receiptState = "confirmed";
  });
  return event;
}
