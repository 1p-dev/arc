/**
 * Answering a file read from a file that is already open, for the two file
 * reads in `handler.ts`: the workspace-file route and the media-file route.
 *
 * Each route checks a file's real path first (`realFileWithin`). Opening that
 * path by name again to stream it followed a folder on the way that an agent
 * had swapped for a link in between, so a file outside the workspace or the
 * media store was served (found beside the PowerPoint preview's same gap,
 * 2026-10-20). The file is opened once, through the safe reader
 * (`openSafeExistingFileAsync`: the descriptor walk, no link anywhere on the
 * way), and everything the answer says, its size, its validators and its
 * bytes, comes from that handle.
 */
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream";
import { openSafeExistingFileAsync } from "../../knowledge/memory-space-safe-read.js";
import { isNotModified } from "../control-ui-static.js";
import { resolveByteRange, satisfiedContentRange, unsatisfiedContentRange } from "./byte-range.js";

const UNSAFE = "workspace_file_unsafe";
const UNREADABLE = "workspace_file_unreadable";

/**
 * An open file and what is served from it; the caller hands it to
 * `answerFromOpenFile`, which closes it. `mtimeMs` is the stat's own number,
 * which the ETag is built from (`buildWorkspaceFileEtag` truncates it, and
 * `mtime` is rounded to the millisecond), and `mtime` gives Last-Modified.
 */
export type OpenFile = { handle: FileHandle; size: number; mtimeMs: number; mtime: Date };

/** The regular file at `realPath` inside `realRoot`, opened through the safe reader, or why it was not. */
export async function openInsideRoot(realRoot: string, realPath: string): Promise<OpenFile | "missing" | "unsafe"> {
  try {
    const opened = await openSafeExistingFileAsync(realRoot, realPath, UNSAFE, UNREADABLE);
    if (!opened) {
      return "missing";
    }
    const { size, mtimeMs, mtime } = opened.stats;
    return { handle: opened.handle, size, mtimeMs, mtime };
  } catch (error) {
    // Unreadable is answered as missing, as a failed stat always was.
    return (error as Error | undefined)?.message === UNSAFE ? "unsafe" : "missing";
  }
}

/**
 * A file the gateway wrote itself (the preview's cached PDF), opened without
 * following a link and without blocking on a FIFO (O_NONBLOCK), then refused
 * unless it is a regular file. The cache is gateway-only, but a non-regular
 * entry swapped in at a known key must neither hang a libuv thread nor stream.
 */
export async function openPrivateFile(filePath: string): Promise<FileHandle | null> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(filePath, flags).catch(() => null);
  if (handle && !(await handle.stat()).isFile()) {
    await handle.close();
    return null;
  }
  return handle;
}

/**
 * Streams `[start, end]` of the open file; the stream closes the file when it
 * ends or fails. The end is always given, so the body is bounded to what the
 * length header promised: a file that grew after its size was read does not
 * spill extra bytes onto a keep-alive socket, where they would sit in front of
 * the next response. The caller never streams an empty range (`end >= start`).
 */
function streamOpenFile(file: OpenFile, res: ServerResponse, start: number, end: number): void {
  pipeline(file.handle.createReadStream({ start, end }), res, () => {
    // A client that went away mid-stream: the stream, and with it the file, is closed already.
  });
}

/**
 * Answers a GET from an open file: 304 when the browser's copy is current
 * (If-None-Match decides whenever it is sent: a deck rewritten with its
 * modification time kept has a new ETag but no newer date), 416 for a range
 * that cannot be served, 206 for one that can, else the whole file. `headers` go on every
 * answer but the 416, which carries `baseHeaders`. The file is closed once the
 * answer is done.
 */
export async function answerFromOpenFile(
  req: IncomingMessage,
  res: ServerResponse,
  file: OpenFile,
  answer: { etag: string; headers: Record<string, string>; baseHeaders: Record<string, string> },
): Promise<void> {
  let streaming = false;
  try {
    const rangeHeader = req.headers?.range;
    if (!rangeHeader && isNotModified(req, { etag: answer.etag, mtimeMs: file.mtimeMs })) {
      res.writeHead(304, answer.headers);
      res.end();
      return;
    }
    if (!rangeHeader) {
      res.writeHead(200, { ...answer.headers, "Content-Length": file.size });
      if (file.size === 0) {
        // No stream for an empty file: a read stream with end -1 throws, and
        // `{ start: 0 }` would run to EOF and could spill bytes a grow added.
        res.end();
        return;
      }
      streaming = true;
      streamOpenFile(file, res, 0, file.size - 1);
      return;
    }
    // Through the shared parser (`./byte-range.ts`), which is where this route's own two defects were fixed: a
    // suffix range served the head of the file at the right length, and a bare `bytes=-` served the whole of it.
    const requested = resolveByteRange(rangeHeader, file.size);
    if (requested.kind !== "range") {
      res.writeHead(416, { ...answer.baseHeaders, "Content-Range": unsatisfiedContentRange(file.size) });
      res.end();
      return;
    }
    const { start, end } = requested;
    res.writeHead(206, {
      ...answer.headers,
      "Content-Length": end - start + 1,
      "Content-Range": satisfiedContentRange(start, end, file.size),
    });
    streaming = true;
    streamOpenFile(file, res, start, end);
  } finally {
    if (!streaming) {
      await file.handle.close();
    }
  }
}
