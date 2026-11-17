import type { ServerResponse } from "node:http";

/**
 * The response side of a call: how much of it the endpoint will hold for a
 * caller that is not reading, and how long it will wait for the end to leave.
 *
 * The upstream event stream (pi-ai's `EventStream`) is push-based: its adapters
 * keep reading the provider whether or not anything consumes, and its queue has
 * no limit. So the handlers never stop pulling events. They consume every one
 * the moment it arrives and write it to the response, which makes everything
 * the endpoint holds for a caller visible in one place, `res.writableLength`.
 * There is no wait on `drain` anywhere.
 *
 * What is held is judged in three ways, because three different things can
 * make it large:
 *
 * - A caller that does not read. Between upstream events, `checkpoint` notes
 *   when the buffer is past `STREAM_WRITE_BUFFER_CAP_BYTES`, and cuts the caller
 *   once it has stayed past it for `STREAM_BACKLOG_GRACE_MS`. A time, not a
 *   count of events, because the endpoint itself writes some events in one
 *   synchronous burst (a Responses tool call writes its arguments three times
 *   and the final text four) that no reader can drain mid-burst: a healthy
 *   caller is over the cap for a moment after one, and must not be judged by
 *   that moment.
 * - A single burst far past anything a reply needs. `write` throws past
 *   `STREAM_BURST_CEILING_BYTES`, so what one caller can hold is bounded in
 *   absolute terms, whatever one event produces.
 * - A response that has been ended and never leaves. `end` starts a flush
 *   deadline (`guardFlush`), and the server sets none of its own.
 *
 * The worst case held for one caller is therefore the ceiling (16 MiB) plus one
 * frame, and only inside a burst the model's own output size produced; for a
 * caller that stops reading it is the cap plus what the model produces in the
 * grace window.
 *
 * Read every figure here, and in `llm-endpoint.md`, as a bound on
 * `res.writableLength`, which is not a count of bytes held:
 *
 * - The writers pass strings (a forwarded reply passes the upstream's bytes,
 *   counted as bytes), and for a string chunk Node adds its length in
 *   UTF-16 code units, not the bytes that will be sent. Text outside Latin-1
 *   is held as two bytes per unit in the string and takes up to three bytes
 *   per unit once encoded. The heap held for a caller can therefore be a few
 *   times the figure, and more for non-Latin text.
 * - Chunked encoding adds framing to each write that the figure does not count.
 *
 * There is also a time axis. The cap is a rate, not a total: a caller that
 * drains just enough to stay under it, or one that dips under it before every
 * grace window runs out (see `checkpoint`), is never cut for it. Such a caller
 * can hold about the cap, in the units above, for as long as the call runs,
 * which is the 60 minute ceiling (`STREAM_TOTAL_TIMEOUT_MS`).
 */

/** The most a streaming caller may stay behind by, in `res.writableLength` units (see the note above): 1 MiB. */
export const STREAM_WRITE_BUFFER_CAP_BYTES = 1_048_576;

/** How long a caller may stay past the cap, judged between upstream events, before it is cut. */
export const STREAM_BACKLOG_GRACE_MS = 5_000;

/** The most a response may hold even inside one synchronous burst, in `res.writableLength` units: 16 MiB. */
export const STREAM_BURST_CEILING_BYTES = 16 * 1_048_576;

/** How long an ended response may take to flush before the connection is dropped. */
export const RESPONSE_FLUSH_TIMEOUT_MS = 30_000;

/** The caller is not reading, and what the endpoint holds for it is past what it will hold. */
export class StreamStalledError extends Error {
  constructor() {
    super("The caller stopped reading the stream.");
    this.name = "StreamStalledError";
  }
}

/**
 * Drops the connection if an ended response has not flushed within
 * `RESPONSE_FLUSH_TIMEOUT_MS`. Call it right after `res.end(...)`. The timer is
 * cleared by `finish` and by `close`, so a response that is read, or whose
 * caller goes away, leaves none behind.
 */
export function guardFlush(res: ServerResponse): void {
  if (res.writableFinished || res.destroyed) {
    return;
  }
  const timer = setTimeout(() => res.destroy(), RESPONSE_FLUSH_TIMEOUT_MS);
  timer.unref?.();
  const clear = () => clearTimeout(timer);
  res.once("finish", clear);
  res.once("close", clear);
}

export type StreamWriter = {
  /** Writes a frame, or the bytes of a forwarded reply. Throws `StreamStalledError` only past the burst ceiling. */
  write: (chunk: string | Uint8Array) => void;
  /**
   * Called between upstream events. Throws `StreamStalledError` once the caller
   * has stayed past the cap for the grace window.
   */
  checkpoint: () => void;
  /**
   * The upstream produced an event, so it is alive: restart the idle clock,
   * unless the caller is already past Node's own high-water mark behind
   * (`writableNeedDrain`). A caller that has stopped reading then stops
   * earning the call more time, and is cut by the idle window.
   */
  onUpstreamEvent: () => void;
  /** Ends the response under the flush deadline. */
  end: () => void;
  /** Writes a closing sequence and ends. A caller past the ceiling gets the connection dropped instead. */
  endWith: (write: () => void) => void;
};

export function createStreamWriter(res: ServerResponse, idle: { ms: number; arm: (ms: number) => void }): StreamWriter {
  let overSince: number | undefined;
  const end = () => {
    res.end();
    guardFlush(res);
  };
  return {
    write: (chunk) => {
      if (res.writableLength > STREAM_BURST_CEILING_BYTES) {
        throw new StreamStalledError();
      }
      res.write(chunk);
    },
    checkpoint: () => {
      if (res.writableLength <= STREAM_WRITE_BUFFER_CAP_BYTES) {
        overSince = undefined;
        return;
      }
      const now = Date.now();
      overSince ??= now;
      if (now - overSince >= STREAM_BACKLOG_GRACE_MS) {
        throw new StreamStalledError();
      }
    },
    onUpstreamEvent: () => {
      if (res.writableNeedDrain !== true) {
        idle.arm(idle.ms);
      }
    },
    end,
    endWith: (write) => {
      try {
        write();
      } catch (error) {
        if (error instanceof StreamStalledError) {
          res.destroy();
          return;
        }
        throw error;
      }
      end();
    },
  };
}
