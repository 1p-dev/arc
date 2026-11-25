/**
 * A Sidekick file read, whole or in part.
 *
 * Sidekick answers one `fs.read` with at most 1 MiB unless the call names more, so a 1.2 MB PDF came back as its first
 * megabyte, and the only sign was a byte count in passing (Frank's PC, 25 Nov 2026, A-1125-38). A read that names no
 * offset and no size wants the whole file, so it goes on reading, a default-sized call at a time, until the file ends or
 * it holds as much as one call may answer at most. One that names either is a page the model chose, and is read as
 * asked. Whatever is still left over is said in the result, with the offset the rest starts at.
 */

import { SIDEKICK_FS_READ_DEFAULT_BYTES, SIDEKICK_FS_READ_MAX_BYTES } from "../../infra/sidekick-contract.js";
import { formatCount } from "../bash-tools.exec-node-output.js";
import { fsReadBytes, type SidekickFsRead } from "./nodes-files.js";

/** One `fs.read` on the computer. */
export type FsReadOnce = (page: { offset?: number; maxBytes?: number }) => Promise<SidekickFsRead>;

/** A read as the model sees it: what arrived, where in the file it began, and where the rest starts if it is cut. */
export type FsReadSpan = {
  read: SidekickFsRead;
  /** The byte the read began at. */
  startOffset: number;
  /** The bytes it holds. */
  bytes: number;
  /** The byte the rest of the file starts at, when the read stopped before the end. */
  nextOffset?: number;
};

const UTF8 = new TextDecoder("utf-8", { fatal: true });

function isUtf8(bytes: Buffer): boolean {
  try {
    UTF8.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure. The pages of one read as one: their bytes in order, as text when every page was text or the bytes still read
 * as text once joined (a page may end inside a character, which the computer then sends as binary), else as binary.
 */
export function joinFsReads(pages: readonly SidekickFsRead[]): SidekickFsRead {
  const first = pages[0];
  if (!first) {
    throw new Error("fs_read joined no pages");
  }
  if (pages.length === 1) {
    return first;
  }
  const last = pages[pages.length - 1] ?? first;
  const bytes = Buffer.concat(pages.map(fsReadBytes));
  const text = pages.every((page) => page.encoding === "utf8") || isUtf8(bytes);
  const size = last.size ?? first.size;
  return {
    path: first.path,
    encoding: text ? "utf8" : "base64",
    content: bytes.toString(text ? "utf8" : "base64"),
    ...(size === undefined ? {} : { size }),
    ...(last.truncated === undefined ? {} : { truncated: last.truncated }),
  };
}

/** Pure. Where the rest of the file starts, when a read that began at `start` and holds `bytes` stopped early. */
function nextOffsetOf(read: SidekickFsRead, start: number, bytes: number): number | undefined {
  const end = start + bytes;
  if (read.size !== undefined) {
    return end < read.size ? end : undefined;
  }
  return read.truncated === true ? end : undefined;
}

/**
 * Read a file on the computer: as asked when the model named an offset or a size, else the whole of it up to the most
 * one call may answer, a default-sized call at a time.
 */
export async function readFsFile(
  readOnce: FsReadOnce,
  params: { offset?: number; maxBytes?: number },
): Promise<FsReadSpan> {
  const startOffset = params.offset ?? 0;
  const chosen = params.offset !== undefined || params.maxBytes !== undefined;
  const first = await readOnce({
    ...(params.offset === undefined ? {} : { offset: params.offset }),
    ...(params.maxBytes === undefined ? {} : { maxBytes: params.maxBytes }),
  });
  const pages = [first];
  let bytes = fsReadBytes(first).length;
  let last = first;
  while (!chosen && last.truncated === true && bytes > 0 && bytes < SIDEKICK_FS_READ_MAX_BYTES) {
    const page = await readOnce({
      offset: bytes,
      maxBytes: Math.min(SIDEKICK_FS_READ_DEFAULT_BYTES, SIDEKICK_FS_READ_MAX_BYTES - bytes),
    });
    const got = fsReadBytes(page).length;
    pages.push(page);
    bytes += got;
    last = page;
    if (got === 0) {
      break;
    }
  }
  const read = joinFsReads(pages);
  const nextOffset = nextOffsetOf(read, startOffset, bytes);
  return { read, startOffset, bytes, ...(nextOffset === undefined ? {} : { nextOffset }) };
}

/**
 * Pure. The plain line a cut read ends with: how much it holds of how much, and the offset to read on from, which goes
 * in bare so it can be pasted into the next call.
 */
export function describeFsReadCut(span: FsReadSpan): string | undefined {
  if (span.nextOffset === undefined) {
    return undefined;
  }
  const size = span.read.size;
  const from = span.startOffset > 0 ? ` from byte ${span.startOffset}` : "";
  const total = size !== undefined ? ` of ${formatCount(size)}` : "";
  const left = size !== undefined ? `the other ${formatCount(size - span.nextOffset)} bytes` : "the rest";
  return (
    `Cut short: this read holds ${formatCount(span.bytes)}${total} bytes${from}, and ${left} start at offset=${span.nextOffset}. ` +
    `Read on with fs_read offset=${span.nextOffset} (one call answers at most ${formatCount(SIDEKICK_FS_READ_MAX_BYTES)} bytes, set with maxBytes).`
  );
}
