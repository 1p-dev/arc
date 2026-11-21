import type { NodeProcessStreamCall, NodeProcessStreamError } from "./node-process-stream-call.js";
import {
  SIDEKICK_PROCESS_STREAM_CLOSE_VERB,
  SIDEKICK_PROCESS_STREAM_MAX_WRITE_BYTES,
  SIDEKICK_PROCESS_STREAM_WRITE_VERB,
  SIDEKICK_STREAM_OFFSET,
} from "./sidekick-process-stream.js";

const WRITE_TIMEOUT_MS = 20_000;

/**
 * A process stream's stdin, as a web `WritableStream` the ACP client writes to.
 *
 * One write at a time, from the offset the computer last acknowledged: a write
 * whose answer was lost goes again and lands once, a short answer (the pipe
 * stayed full) sends the rest, and `SIDEKICK_STREAM_OFFSET` with an `expected`
 * further on says an earlier write landed. When nothing is waiting an empty
 * write goes every `renewMs`, which renews the computer's lease. A writer is
 * held while a whole write's worth waits, so a fast one meets the pipe's pace.
 */
export class NodeProcessStreamInput {
  readonly writable: WritableStream<Uint8Array>;
  private readonly queue: Uint8Array[] = [];
  private queued = 0;
  private acked = 0;
  private closeAsked = false;
  private ended = false;
  private wakeUp: (() => void) | undefined;
  private drained: (() => void) | undefined;

  constructor(
    private readonly opts: {
      streamId: string;
      call: NodeProcessStreamCall;
      renewMs: number;
      /** The input could not go on; the stream ends with this. */
      onFailed: (error: NodeProcessStreamError) => void;
      onAbort: () => Promise<void>;
    },
  ) {
    this.writable = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        if (this.ended) {
          throw new Error("the process stream has ended");
        }
        this.queue.push(chunk);
        this.queued += chunk.byteLength;
        this.wake();
        while (this.queued > SIDEKICK_PROCESS_STREAM_MAX_WRITE_BYTES && !this.ended) {
          await new Promise<void>((resolve) => {
            this.drained = resolve;
          });
        }
      },
      close: async () => {
        this.closeAsked = true;
        this.wake();
      },
      abort: async () => {
        await this.opts.onAbort();
      },
    });
  }

  start(): void {
    void this.pump();
  }

  /** The stream has ended: stop sending and let every waiting writer go. */
  end(): void {
    this.ended = true;
    this.wake();
    this.letWriterOn();
  }

  private wake() {
    this.wakeUp?.();
    this.wakeUp = undefined;
  }

  private letWriterOn() {
    this.drained?.();
    this.drained = undefined;
  }

  /** Acknowledged up to `reached`: those bytes leave the queue. */
  private advance(reached: number) {
    let left = Math.max(0, reached - this.acked);
    this.acked = Math.max(this.acked, reached);
    while (left > 0 && this.queue.length > 0) {
      const head = this.queue[0];
      if (head.byteLength <= left) {
        left -= head.byteLength;
        this.queued -= head.byteLength;
        this.queue.shift();
      } else {
        this.queue[0] = head.subarray(left);
        this.queued -= left;
        left = 0;
      }
    }
    this.letWriterOn();
  }

  private front(limit: number): Buffer {
    const parts: Uint8Array[] = [];
    let size = 0;
    for (const chunk of this.queue) {
      if (size >= limit) {
        break;
      }
      const part = chunk.subarray(0, limit - size);
      parts.push(part);
      size += part.byteLength;
    }
    return Buffer.concat(parts);
  }

  /** True when the idle wait ran out, false when something was written or the stream ended. */
  private idle(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(true), this.opts.renewMs);
      this.wakeUp = () => {
        clearTimeout(timer);
        resolve(false);
      };
    });
  }

  private async pump() {
    const { call, streamId } = this.opts;
    while (!this.ended) {
      if (this.queued === 0) {
        this.letWriterOn();
        if (this.closeAsked) {
          await call(SIDEKICK_PROCESS_STREAM_CLOSE_VERB, { streamId }, WRITE_TIMEOUT_MS);
          return;
        }
        const renewDue = await this.idle();
        if (!renewDue || this.ended) {
          continue;
        }
      }
      // With nothing queued this is the empty write that renews the lease.
      const batch = this.front(SIDEKICK_PROCESS_STREAM_MAX_WRITE_BYTES);
      const sent = await call(
        SIDEKICK_PROCESS_STREAM_WRITE_VERB,
        { streamId, offset: this.acked, data: batch.toString("base64") },
        WRITE_TIMEOUT_MS,
      );
      if (sent.ok) {
        this.advance(typeof sent.payload.offset === "number" ? sent.payload.offset : this.acked);
        continue;
      }
      const expected = (sent.error.details as { expected?: unknown } | undefined)?.expected;
      if (sent.error.code === SIDEKICK_STREAM_OFFSET && typeof expected === "number" && expected > this.acked) {
        this.advance(expected);
        continue;
      }
      if (!this.ended) {
        this.opts.onFailed(sent.error);
      }
      return;
    }
  }
}
