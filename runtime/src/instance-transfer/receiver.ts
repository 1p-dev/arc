import { reserveStorage, type StorageReservation } from "../infra/storage-admission.js";
import { LIMITS, TransferError, backoff, retryable, safeReason, type Receipt } from "./contract.js";
import { downloadFile } from "./download.js";
import { request, requestSignal, responseBytes, responseFailure, transferUrl } from "./network.js";
import { observe } from "./observation.js";
import type { Partials } from "./partials.js";
import type { InstanceTransferPorts, TransferReservation } from "./ports.js";
import type { SetRow, TransferStore } from "./store.js";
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
  private async fail(setId: string, reason: TransferError["reason"], terminal: boolean) {
    await this.store.change(setId, (row, files) => {
      if (row.state === "cancelled" || row.state === "revoked") {
        return false;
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
            files.push({ ...file, index, state: "pending", bytesDone: 0 });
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
        await this.store.change(row.setId, (current, entries) => {
          if (current.state === "cancelled") {
            return false;
          }
          const entry = entries[file.index];
          entry.bytesDone = size;
          if (found) {
            entry.state = "arrived";
            entry.publishedRef = found.publishedRef;
            entry.outcome = "skipped_identical";
          }
        });
        if (found) {
          await this.partials.remove(row.setId, file.index);
        }
      }
      files = this.store.files(row.setId);
      const pending = files.filter((f) => f.state === "pending");
      if (pending.length) {
        const bytes = pending.reduce((sum, file) => sum + file.length, 0);
        const admitted = await this.ports.admitStorage(bytes, row.destination!);
        if ("ok" in admitted) {
          throw new TransferError(safeReason(admitted.reason));
        }
        destinationReservation = admitted;
        const temp = await reserveStorage({
          demands: [
            {
              path: this.partials.root(),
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
          const remaining = this.store.files(row.setId).filter((f) => f.state === "pending");
          const partialBytes = remaining.reduce((sum, file) => sum + file.length - file.bytesDone, 0);
          const publishBytes = remaining.reduce((sum, file) => sum + file.length, 0);
          const a = await destinationReservation!.revalidate({ partialBytes, publishBytes });
          if (!a.ok) {
            throw new TransferError("storage_refused");
          }
          const b = await tempReservation!.revalidate([
            { path: this.partials.root(), peakBytes: partialBytes, label: "transfer staging" },
          ]);
          if (!b.ok) {
            throw new TransferError("storage_refused");
          }
        };
        let cursor = 0;
        const worker = async () => {
          while (cursor < pending.length && !signal.aborted) {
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
                  await this.store.change(row.setId, (current, entries) => {
                    if (current.state === "cancelled") {
                      return false;
                    }
                    entries[file.index].bytesDone = bytes;
                  });
                  observe(this.ports, this.store, row.setId, "fetching");
                },
              });
              await this.store.change(row.setId, (_current, entries) => {
                // Cancellation cannot undo an atomic publish already inside the consumer.
                // Record its successful outcome even when the rest of the set was cancelled.
                const entry = entries[file.index];
                entry.state = "arrived";
                entry.bytesDone = entry.length;
                entry.publishedRef = published.publishedRef;
                entry.outcome = "received";
                delete entry.reason;
              });
              await this.partials.remove(row.setId, file.index);
            } catch (error) {
              const reason = signal.aborted
                ? "cancelled"
                : error instanceof TransferError
                  ? safeReason(error.reason)
                  : "interrupted";
              const terminal = !retryable(reason) || row.attempts >= LIMITS.attempts;
              await this.store.change(row.setId, (current, entries) => {
                if (current.state === "cancelled") {
                  return false;
                }
                entries[file.index].reason = reason;
                if (terminal) {
                  entries[file.index].state = "failed";
                }
              });
              if (terminal) {
                await this.partials.remove(row.setId, file.index);
              }
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(LIMITS.concurrency, pending.length) }, worker));
      }
      await this.store.change(row.setId, (current, entries) => {
        if (current.state === "cancelled") {
          return false;
        }
        current.state = entries.some((f) => f.state === "pending")
          ? "offered"
          : entries.every((f) => f.state === "arrived")
            ? "arrived"
            : "failed";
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
      await this.fail(row.setId, reason, !retryable(reason) || row.attempts >= LIMITS.attempts);
    } finally {
      destinationReservation?.release();
      tempReservation?.release();
      const current = this.store.get(row.setId);
      if (current && ["arrived", "failed", "cancelled"].includes(current.state)) {
        for (const file of this.store.files(row.setId)) {
          await this.partials.remove(row.setId, file.index);
        }
        observe(this.ports, this.store, row.setId, current.state === "arrived" ? "arrived" : "failed");
      }
    }
  }
  async receipt(row: SetRow, signal: AbortSignal): Promise<void> {
    if (row.receiptState !== "pending" || row.receiptNextAt > this.now()) {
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
    try {
      const response = await request(this.ports, row.peerId, transferUrl(row.offer.manifestUrl, "receipt"), {
        method: "POST",
        signal: requestSignal(signal),
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify(receipt)),
      });
      confirmed = response.status === 204;
      await response.body?.cancel();
    } catch {
      /* The durable pending receipt is retried only by touch(). */
    }
    await this.store.change(row.setId, (current) => {
      current.receiptState = confirmed
        ? "confirmed"
        : current.receiptAttempts >= LIMITS.attempts
          ? "stopped"
          : "pending";
      current.receiptNextAt = this.now() + backoff(current.receiptAttempts);
    });
  }
}
