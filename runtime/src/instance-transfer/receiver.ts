import { reserveStorage, type StorageReservation } from "../infra/storage-admission.js";
import {
  LIMITS,
  TransferError,
  TransferFetchRefusal,
  backoff,
  retryable,
  safeReason,
  type Receipt,
} from "./contract.js";
import { downloadFile } from "./download.js";
import { request, requestSignal, responseBytes, responseFailure, transferUrl } from "./network.js";
import { observe } from "./observation.js";
import type { Partials } from "./partials.js";
import type { InstanceTransferPorts, TransferReservation } from "./ports.js";
import { projectStatus, type SetRow, type TransferStore } from "./store.js";
import { parseManifest } from "./validation.js";

export class Receiver {
  constructor(
    private readonly ports: InstanceTransferPorts,
    private readonly store: TransferStore,
    private readonly partials: Partials,
  ) {}
  private now() {
    return (this.ports.now ?? Date.now)();
  }
  private async fail(setId: string, reason: TransferError["reason"], terminal: boolean, refundAttempt = false) {
    await this.store.change(setId, (row, files) => {
      if (row.state === "cancelled" || row.state === "revoked") {
        return false;
      }
      if (refundAttempt && !terminal && row.attempts > 0) {
        row.attempts--;
      }
      row.failure = reason;
      row.state = terminal ? "failed" : "offered";
      row.nextAttemptAt = this.now() + backoff(row.attempts);
      if (terminal) {
        for (const file of files) {
          if (file.state !== "arrived") {
            file.state = "failed";
            file.reason = reason;
          }
        }
        row.receiptState = "pending";
      }
    });
  }
  async fetch(row: SetRow, signal: AbortSignal): Promise<void> {
    let destinationReservation: TransferReservation | undefined;
    let tempReservation: StorageReservation | undefined;
    try {
      if (row.expiresAt <= this.now()) {
        throw new TransferError("expired");
      }
      if (!row.manifest) {
        const response = await request(this.ports, row.peerId, row.offer.manifestUrl, {
          method: "GET",
          signal: requestSignal(signal),
          headers: { "accept-encoding": "identity" },
        });
        if (response.status !== 200) {
          throw await responseFailure(response);
        }
        const bytes = await responseBytes(response);
        const manifest = parseManifest(bytes, row.offer);
        if (!manifest) {
          throw new TransferError("invalid_manifest");
        }
        await this.store.change(row.setId, (current, files) => {
          if (current.state === "cancelled") {
            return false;
          }
          current.manifest = bytes.toString("utf8");
          for (const [index, file] of manifest.files.entries()) {
            files.push({
              relativePath: file.relativePath,
              length: file.length,
              sha256: file.sha256,
              mediaType: file.mediaType,
              index,
              state: "pending",
              bytesDone: 0,
            });
          }
        });
        row = this.store.get(row.setId)!;
      }
      let files = this.store.files(row.setId);
      // All names and content identities have been validated before local lookup or storage admission.
      for (const file of files) {
        signal.throwIfAborted();
        if (file.state !== "pending") {
          continue;
        }
        const found = await this.ports.findExisting?.({
          destination: row.destination!,
          relativePath: file.relativePath,
          sha256: file.sha256,
          length: file.length,
        });
        const size = found ? file.length : await this.partials.size(row.setId, file.index, file.length);
        file.bytesDone = size;
        if (found) {
          file.state = "arrived";
          file.publishedRef = found.publishedRef;
          file.outcome = "skipped_identical";
        }
        if (found) {
          await this.partials.remove(row.setId, file.index);
        }
      }
      await this.store.change(row.setId, (current, entries) => {
        if (current.state === "cancelled") {
          return false;
        }
        entries.splice(0, entries.length, ...files);
      });
      observe(this.ports, this.store, row.setId, "fetching");
      files = this.store.files(row.setId);
      const pending = files.filter((f) => f.state === "pending");
      let hadBusy = false;
      let hadNonBusyFailure = false;
      if (pending.length) {
        const bytes = pending.reduce((sum, file) => sum + file.length, 0);
        const admitted = await this.ports.admitStorage(bytes, row.destination!);
        if ("ok" in admitted) {
          throw new TransferError(safeReason(admitted.reason));
        }
        destinationReservation = admitted;
        const stagingRoot = this.partials.root(row.setId);
        const temp = await reserveStorage({
          demands: [
            {
              path: stagingRoot,
              peakBytes: pending.reduce((sum, file) => sum + file.length - file.bytesDone, 0),
              label: "transfer staging",
            },
          ],
        });
        if (!temp.ok) {
          throw new TransferError("storage_refused");
        }
        tempReservation = temp.reservation;
        const revalidate = async () => {
          const remaining = pending.filter((f) => f.state === "pending");
          const partialBytes = remaining.reduce((sum, file) => sum + file.length - file.bytesDone, 0);
          const publishBytes = remaining.reduce((sum, file) => sum + file.length, 0);
          const a = await destinationReservation!.revalidate({ partialBytes, publishBytes });
          if (!a.ok) {
            throw new TransferError("storage_refused");
          }
          const b = await tempReservation!.revalidate([
            { path: stagingRoot, peakBytes: partialBytes, label: "transfer staging" },
          ]);
          if (!b.ok) {
            throw new TransferError("storage_refused");
          }
        };
        let cursor = 0;
        const worker = async () => {
          // The first busy answer ends the pass: the sender is full, so asking for each remaining
          // file (up to the set's whole list, every pass) would only add load. The next pass retries.
          while (cursor < pending.length && !signal.aborted && !hadBusy) {
            const file = pending[cursor++];
            try {
              const published = await downloadFile({
                ports: this.ports,
                row,
                file,
                partials: this.partials,
                signal,
                revalidate,
                checkpoint: async (bytes) => {
                  await this.store.checkpoint(row.setId, file.index, bytes);
                  if (!signal.aborted) {
                    observe(this.ports, this.store, row.setId, "fetching", () => projectStatus(row, files));
                  }
                },
              });
              await this.store.changeFile(row.setId, file.index, (entry) => {
                // Cancellation cannot undo an atomic publish already inside the consumer.
                // Record its successful outcome even when the rest of the set was cancelled.
                entry.state = "arrived";
                entry.bytesDone = entry.length;
                entry.publishedRef = published.publishedRef;
                entry.outcome = "received";
                delete entry.reason;
              });
              file.state = "arrived";
              file.outcome = "received";
              delete file.reason;
              await this.partials.remove(row.setId, file.index);
            } catch (error) {
              const reason = signal.aborted
                ? "cancelled"
                : error instanceof TransferError
                  ? safeReason(error.reason)
                  : "interrupted";
              const busyRefusal = reason === "busy" && !(error instanceof TransferFetchRefusal);
              if (busyRefusal) {
                hadBusy = true;
              } else {
                hadNonBusyFailure = true;
              }
              const terminal =
                error instanceof TransferFetchRefusal ||
                !retryable(reason) ||
                (!busyRefusal && row.attempts >= LIMITS.attempts);
              await this.store.changeFile(row.setId, file.index, (entry, state) => {
                if (state === "cancelled") {
                  return false;
                }
                entry.reason = reason;
                entry.bytesDone = file.bytesDone;
                if (terminal) {
                  entry.state = "failed";
                }
              });
              file.reason = reason;
              if (terminal) {
                file.state = "failed";
                await this.partials.remove(row.setId, file.index);
              }
            }
            observe(this.ports, this.store, row.setId, "fetching");
          }
        };
        const settled = await Promise.allSettled(
          Array.from({ length: Math.min(LIMITS.concurrency, pending.length) }, worker),
        );
        const rejected = settled.find((result) => result.status === "rejected");
        if (rejected) {
          throw rejected.reason;
        }
      }
      await this.store.change(row.setId, (current, entries) => {
        if (current.state === "cancelled") {
          return false;
        }
        const stillPending = entries.some((f) => f.state === "pending");
        if (stillPending && hadBusy && !hadNonBusyFailure && current.attempts > 0) {
          // A pass where unfinished files only met busy refusals did not fail;
          // preserve the attempt budget while the offer's TTL still bounds retries.
          current.attempts--;
        }
        current.state = stillPending ? "offered" : entries.every((f) => f.state === "arrived") ? "arrived" : "failed";
        current.nextAttemptAt = this.now() + backoff(current.attempts);
        if (current.state !== "offered") {
          current.receiptState = "pending";
        }
      });
    } catch (error) {
      const reason = signal.aborted
        ? "cancelled"
        : error instanceof TransferError
          ? safeReason(error.reason)
          : "interrupted";
      const busyRefusal = reason === "busy" && !(error instanceof TransferFetchRefusal);
      await this.fail(
        row.setId,
        reason,
        error instanceof TransferFetchRefusal ||
          !retryable(reason) ||
          (!busyRefusal && row.attempts >= LIMITS.attempts),
        busyRefusal,
      );
    } finally {
      destinationReservation?.release();
      tempReservation?.release();
      const current = this.store.get(row.setId);
      if (current && ["arrived", "failed"].includes(current.state)) {
        for (const file of this.store.files(row.setId)) {
          await this.partials.remove(row.setId, file.index);
        }
        observe(this.ports, this.store, row.setId, current.state === "arrived" ? "arrived" : "failed");
      } else if (current?.state === "offered") {
        observe(this.ports, this.store, row.setId, "retrying");
      }
    }
  }
  async receipt(row: SetRow, signal: AbortSignal): Promise<void> {
    if (row.receiptState !== "pending" || row.receiptNextAt > this.now()) {
      return;
    }
    if (row.receiptAttempts >= LIMITS.attempts) {
      await this.store.change(row.setId, (current) => {
        current.receiptState = "stopped";
      });
      return;
    }
    const files = this.store.files(row.setId);
    // An invalid manifest has no trusted per-file outcomes; do not manufacture them.
    if (files.length !== row.offer.fileCount) {
      await this.store.change(row.setId, (current) => {
        current.receiptState = "stopped";
      });
      return;
    }
    const receipt: Receipt = {
      v: 1,
      setId: row.setId,
      manifestSha256: row.offer.manifestSha256,
      files: files.map((file) =>
        file.state === "arrived"
          ? { index: file.index, ok: true, outcome: file.outcome ?? "received" }
          : { index: file.index, ok: false, reason: file.reason ?? "interrupted" },
      ),
    };
    await this.store.change(row.setId, (current) => {
      current.receiptAttempts++;
    });
    let confirmed = false;
    let refused = false;
    try {
      const response = await request(this.ports, row.peerId, transferUrl(row.offer.manifestUrl, "receipt"), {
        method: "POST",
        signal: requestSignal(signal),
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify(receipt)),
      });
      confirmed = response.status === 204;
      await response.body?.cancel();
    } catch (error) {
      refused = error instanceof TransferFetchRefusal;
      /* Other transport failures leave the durable receipt for touch(). */
    }
    await this.store.change(row.setId, (current) => {
      current.receiptState = confirmed
        ? "confirmed"
        : refused || current.receiptAttempts >= LIMITS.attempts
          ? "stopped"
          : "pending";
      current.receiptNextAt = this.now() + backoff(current.receiptAttempts);
    });
    if (this.store.get(row.setId)?.receiptState === "pending") {
      observe(this.ports, this.store, row.setId, "retrying");
    }
  }
}
