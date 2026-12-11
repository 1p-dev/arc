import fs from "node:fs";
import { warmTranscriptSeedFromWatermarkOrScan } from "../agents/session-file-repair.js";
import { openTranscript } from "../sessions/transcript-file.js";

/**
 * How much of the transcript is read per asynchronous chunk. One megabyte
 * matches the read buffer pi's own loader uses, so the warm pass and the load
 * that follows it move the same amount of file per syscall.
 */
const TRANSCRIPT_WARM_CHUNK_BYTES = 1024 * 1024;

/**
 * Read a transcript through once, asynchronously, before a synchronous writer
 * opens it.
 *
 * `SessionManager.open` loads and parses the WHOLE transcript in its
 * constructor -- `_setSessionFile` calls `loadEntriesFromFile`, which is
 * `openSync`/`readSync` in a loop plus a `JSON.parse` per line -- so every
 * system entry costs one full synchronous pass over the file. That cost is I/O
 * plus parse, and the I/O half is the larger one whenever the file is not in
 * the page cache.
 *
 * Measured on the 0.3.194 tenant: the resource monitor wrote two notices to the
 * main session inside one tick, 9016 ms for the first and 1696 ms for the
 * second -- the same call, on the same file, 1.7 seconds apart. The 5.3x is the
 * page cache; the first read came off the volume cold. This pass pays that half
 * through `fs.promises` in bounded chunks, awaiting between them so timers fire
 * and the readiness probe is answered while it runs, and leaves the writer with
 * the parse and nothing else.
 *
 * Best effort in every direction. A missing, unreadable or truncated file is
 * the writer's to report, with a far better message than anything here could
 * add, and a cache the kernel drops again simply puts us back where we started.
 */
export async function warmTranscriptForSynchronousRead(transcriptPath: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.promises.open>> | undefined;
  try {
    handle = await openTranscript(transcriptPath);
    const buffer = Buffer.allocUnsafe(TRANSCRIPT_WARM_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        return;
      }
    }
  } catch {
    // Nothing to report: the writer opens the same path and answers for it.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Put a transcript in the state a system-entry append wants to find it in,
 * without occupying the event loop.
 *
 * The append itself is now a bounded tail write
 * (`sessions/transcript-tail-append.ts`), which needs one thing this process may
 * not have yet: a raw sequence for the file it can prove current. Seeding that
 * is a read plus a parse of every line -- the second of the two whole-file
 * passes the 0.3.194 block was made of -- so it is done here, asynchronously and
 * in chunks, once per transcript per process. A seed that is already current
 * costs a stat and nothing else.
 *
 * When the seed cannot be taken (a file that changes under the scan, an
 * unreadable one), fall back to warming the page cache: the writer will then
 * take the full `SessionManager` path, and at least its read half is paid.
 */
export async function prepareTranscriptForSystemEntryAppend(transcriptPath: string): Promise<void> {
  if (await warmTranscriptSeedFromWatermarkOrScan(transcriptPath)) {
    return;
  }
  await warmTranscriptForSynchronousRead(transcriptPath);
}
