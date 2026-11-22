import type { NodeProcessStreamCall } from "./node-process-stream-call.js";
import type { RelayConnectionHandler, RelayServer } from "./relay-connection.js";
import {
  SIDEKICK_PROCESS_STREAM_MAX_RELAY_CONNECTIONS,
  SIDEKICK_PROCESS_STREAM_MAX_WRITE_BYTES,
  SIDEKICK_PROCESS_STREAM_RELAY_CLOSE_VERB,
  SIDEKICK_PROCESS_STREAM_RELAY_WRITE_VERB,
  SIDEKICK_STREAM_OFFSET,
} from "./sidekick-process-stream.js";

const WRITE_TIMEOUT_MS = 20_000;
/** How long a write that got nothing through waits before it tries again. */
const NO_PROGRESS_WAIT_MS = 500;

/**
 * The gateway's end of a process stream's relay socket (`sidekick-process-stream.ts`, "The relay"): each connection
 * the companion numbers is handed to the relay's server (`relay-connection.ts`) as it first sends, and what the
 * server answers goes back with `process.stream.relay.write`, one write at a time per connection, from the offset the
 * companion last acknowledged: a write whose answer was lost goes again and lands once, a short answer sends the
 * rest, and `SIDEKICK_STREAM_OFFSET` with an `expected` further on says an earlier write landed. A connection the
 * companion says is closed, or whose write is refused, is ended on both sides; the stream goes on.
 *
 * A computer that numbers more connections than a relay may hold at once has the extra ones closed at once, so the
 * gateway never holds more than the contract allows, whatever a computer sends. Nothing here logs what a connection
 * carries.
 */
export class NodeProcessStreamRelay {
  private readonly connections = new Map<number, RelayLink>();
  private ended = false;

  constructor(
    private readonly opts: {
      streamId: string;
      call: NodeProcessStreamCall;
      serve: RelayServer;
    },
  ) {}

  /** A relay event: bytes from connection `conn`, or its end (`data` null). */
  onEvent(conn: number, data: Uint8Array | null): void {
    if (this.ended) {
      return;
    }
    let link = this.connections.get(conn);
    if (!link) {
      if (data === null) {
        return;
      }
      if (this.connections.size >= SIDEKICK_PROCESS_STREAM_MAX_RELAY_CONNECTIONS) {
        void this.opts.call(
          SIDEKICK_PROCESS_STREAM_RELAY_CLOSE_VERB,
          { streamId: this.opts.streamId, conn },
          WRITE_TIMEOUT_MS,
        );
        return;
      }
      link = new RelayLink(conn, this.opts, () => this.connections.delete(conn));
      this.connections.set(conn, link);
    }
    if (data === null) {
      link.closedByComputer();
    } else {
      link.receive(data);
    }
  }

  /** The stream has ended: every connection ends with it. */
  end(): void {
    this.ended = true;
    // A Map's iteration takes an entry deleted under it in its stride: each link forgets itself as it closes.
    for (const link of this.connections.values()) {
      link.closedByComputer();
    }
    this.connections.clear();
  }
}

/** One relay connection: the server's handler for it, and its writer back to the computer. */
class RelayLink {
  private readonly handler: RelayConnectionHandler;
  private readonly queue: Buffer[] = [];
  private acked = 0;
  private closed = false;
  private pumping = false;
  private waiters: Array<{ until: number; resolve: () => void; reject: (error: Error) => void }> = [];
  private queuedUpTo = 0;

  constructor(
    private readonly conn: number,
    private readonly opts: { streamId: string; call: NodeProcessStreamCall; serve: RelayServer },
    private readonly forget: () => void,
  ) {
    this.handler = opts.serve({
      write: (data) => this.write(data),
      close: () => this.closeFromGateway(),
    });
  }

  receive(data: Uint8Array): void {
    if (!this.closed) {
      this.handler.onData(data);
    }
  }

  /** The companion said it ended (or the stream did): nothing more is sent, and the server is told. */
  closedByComputer(): void {
    this.finish();
  }

  private closeFromGateway(): void {
    if (this.closed) {
      return;
    }
    void this.opts.call(
      SIDEKICK_PROCESS_STREAM_RELAY_CLOSE_VERB,
      { streamId: this.opts.streamId, conn: this.conn },
      WRITE_TIMEOUT_MS,
    );
    this.finish();
  }

  private finish(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.forget();
    this.queue.length = 0;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(new Error("the relay connection has ended"));
    }
    this.handler.onClosed();
  }

  private write(data: Uint8Array): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("the relay connection has ended"));
    }
    this.queue.push(Buffer.from(data));
    this.queuedUpTo += data.byteLength;
    const until = this.queuedUpTo;
    const done = new Promise<void>((resolve, reject) => {
      this.waiters.push({ until, resolve, reject });
    });
    void this.pump();
    return done;
  }

  /** Acknowledged up to `reached`: those bytes leave the queue, and the writes they finish resolve. */
  private advance(reached: number): void {
    let left = Math.max(0, reached - this.acked);
    this.acked = Math.max(this.acked, reached);
    while (left > 0 && this.queue.length > 0) {
      const head = this.queue[0];
      if (head.byteLength <= left) {
        left -= head.byteLength;
        this.queue.shift();
      } else {
        this.queue[0] = head.subarray(left);
        left = 0;
      }
    }
    this.waiters = this.waiters.filter((waiter) => {
      if (waiter.until <= this.acked) {
        waiter.resolve();
        return false;
      }
      return true;
    });
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      return;
    }
    this.pumping = true;
    try {
      while (!this.closed && this.queue.length > 0) {
        const batch = Buffer.concat(this.queue).subarray(0, SIDEKICK_PROCESS_STREAM_MAX_WRITE_BYTES);
        const sent = await this.opts.call(
          SIDEKICK_PROCESS_STREAM_RELAY_WRITE_VERB,
          { streamId: this.opts.streamId, conn: this.conn, offset: this.acked, data: batch.toString("base64") },
          WRITE_TIMEOUT_MS,
        );
        if (this.closed) {
          return;
        }
        // Never past what was sent: a computer cannot acknowledge bytes it was not given.
        const sentUpTo = this.acked + this.queue.reduce((size, chunk) => size + chunk.byteLength, 0);
        if (sent.ok) {
          const reached =
            typeof sent.payload.offset === "number" ? Math.min(sent.payload.offset, sentUpTo) : this.acked;
          if (reached <= this.acked) {
            // Nothing got through (the bridge is not reading): try again shortly, not at once.
            await new Promise((resolve) => setTimeout(resolve, NO_PROGRESS_WAIT_MS));
          }
          this.advance(reached);
          continue;
        }
        const expected = (sent.error.details as { expected?: unknown } | undefined)?.expected;
        if (sent.error.code === SIDEKICK_STREAM_OFFSET && typeof expected === "number" && expected > this.acked) {
          this.advance(Math.min(expected, sentUpTo));
          continue;
        }
        // Closed there, refused, or the computer stayed away past the reconnect window: this connection is over.
        this.finish();
        return;
      }
    } finally {
      this.pumping = false;
    }
  }
}
