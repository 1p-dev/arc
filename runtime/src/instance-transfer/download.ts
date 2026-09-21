/** Range/identity-encoding/partial validation adapted from a2a/files/download.ts. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { LIMITS, TransferError } from "./contract.js";
import { readWithDeadline, request, requestSignal, responseFailure, transferUrl } from "./network.js";
import type { Partials } from "./partials.js";
import type { InstanceTransferPorts } from "./ports.js";
import type { FileRow, SetRow } from "./store.js";

export async function downloadFile(p: {
  ports: InstanceTransferPorts;
  row: SetRow;
  file: FileRow;
  partials: Partials;
  signal: AbortSignal;
  checkpoint(bytes: number): Promise<void>;
  revalidate(): Promise<void>;
}): Promise<{ publishedRef: string }> {
  const { ports, row, file, partials, signal } = p;
  const tempPath = partials.path(row.setId, file.index);
  const release = partials.claim(tempPath);
  if (!release) {
    throw new TransferError("busy");
  }
  try {
    const offset = await partials.size(row.setId, file.index, file.length);
    file.bytesDone = offset;
    const now = ports.now ?? Date.now;
    let checkpointBytes = offset;
    let checkpointAt = now();
    const handle = await fsp.open(
      tempPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== offset) {
        throw new TransferError("interrupted");
      }
      if (offset < file.length) {
        const requestAbort = requestSignal(signal);
        const response = await request(ports, row.peerId, transferUrl(row.offer.manifestUrl, `f/${file.index}`), {
          method: "GET",
          signal: requestAbort,
          headers: {
            "accept-encoding": "identity",
            range: `bytes=${offset}-${file.length - 1}`,
            "if-range": `"${file.sha256}"`,
          },
        });
        if (response.status !== 206) {
          if (response.status === 200) {
            await response.body?.cancel();
            throw new TransferError("range_not_honoured");
          }
          throw await responseFailure(response);
        }
        const encoding = response.headers.get("content-encoding");
        if (
          response.headers.get("content-range") !== `bytes ${offset}-${file.length - 1}/${file.length}` ||
          response.headers.get("etag") !== `"${file.sha256}"` ||
          (encoding && encoding !== "identity") ||
          response.headers.get("content-length") !== String(file.length - offset)
        ) {
          await response.body?.cancel();
          throw new TransferError("range_not_honoured");
        }
        if (!response.body) {
          throw new TransferError("interrupted");
        }
        const reader = response.body.getReader();
        let done = offset;
        try {
          await p.revalidate();
          while (true) {
            const piece = await readWithDeadline(reader, requestAbort);
            if (piece.done) {
              break;
            }
            if (done + piece.value.byteLength > file.length) {
              throw new TransferError("length_mismatch");
            }
            signal.throwIfAborted();
            let written = 0;
            while (written < piece.value.byteLength) {
              const result = await handle.write(piece.value, written, piece.value.byteLength - written);
              if (!result.bytesWritten) {
                throw new TransferError("storage_refused");
              }
              written += result.bytesWritten;
            }
            done += written;
            file.bytesDone = done;
            if (done - checkpointBytes >= LIMITS.checkpointBytes && now() - checkpointAt >= LIMITS.checkpointMs) {
              await p.revalidate();
              await p.checkpoint(done);
              checkpointBytes = done;
              checkpointAt = now();
            }
          }
          if (done !== file.length) {
            throw new TransferError("interrupted");
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    const hash = createHash("sha256");
    const read = await fsp.open(tempPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let length = 0;
    for await (const chunk of read.createReadStream()) {
      hash.update(chunk as Buffer);
      length += (chunk as Buffer).length;
    }
    if (length !== file.length || hash.digest("hex") !== file.sha256) {
      throw new TransferError("hash_mismatch");
    }
    signal.throwIfAborted();
    await p.revalidate();
    const result = await ports.publish({
      tempPath,
      relativePath: file.relativePath,
      destination: row.destination!,
    });
    if ("ok" in result) {
      throw new TransferError(result.reason);
    }
    return result;
  } finally {
    release();
  }
}
