/**
 * The JSON-RPC peer Arc's client speaks ACP with: requests matched to their answers by id, the adapter's requests
 * answered by a handler (a method with none is answered "Method not found"), its notifications handed on, all over
 * the ACP SDK's own newline-delimited framing (`ndJsonStream`).
 *
 * Why not the SDK's client app: it parses every `session/update` with its generated schema before any handler runs
 * (`SessionUpdateRouter`, `@agentclientprotocol/sdk` 1.9.0), and an update that schema refuses never reaches the
 * handler; it is only printed to the console. Claude Code's adapter is built on a newer SDK (2.8.0), so an update
 * whose shape moved would be a turn's text silently gone. Here every message reaches the client as the plain object
 * it is, and the client reads the fields it needs (`events.ts`).
 */

import { type AnyMessage, RequestError, type Stream } from "@agentclientprotocol/sdk";

type Fields = Record<string, unknown>;
type Id = string | number;

export type RpcHandlers = {
  /** The adapter's request; its result is the answer, a thrown `RequestError` its error. */
  request(method: string, params: Fields): unknown;
  notification(method: string, params: Fields): void;
};

const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class AcpRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<Id, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly writer: WritableStreamDefaultWriter<AnyMessage>;
  private ended: Error | undefined;
  private resolveClosed!: () => void;
  /** Settles once the stream ended, or the peer was closed. */
  readonly closed = new Promise<void>((resolve) => {
    this.resolveClosed = resolve;
  });

  constructor(
    private readonly stream: Stream,
    private readonly handlers: RpcHandlers,
  ) {
    this.writer = stream.writable.getWriter();
    void this.read();
  }

  async request<T>(method: string, params: unknown): Promise<T> {
    if (this.ended) {
      throw this.ended;
    }
    const id = this.nextId++;
    const answer = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    await this.write({ jsonrpc: "2.0", id, method, params });
    return (await answer) as T;
  }

  async notify(method: string, params: unknown): Promise<void> {
    if (!this.ended) {
      await this.write({ jsonrpc: "2.0", method, params });
    }
  }

  /** Ends the peer: every request still waiting fails with `reason`. */
  close(reason = "the ACP connection closed"): void {
    if (this.ended) {
      return;
    }
    this.ended = new Error(reason);
    for (const waiting of this.pending.values()) {
      waiting.reject(this.ended);
    }
    this.pending.clear();
    void this.writer.close().catch(() => {});
    this.resolveClosed();
  }

  private async write(message: AnyMessage): Promise<void> {
    try {
      await this.writer.write(message);
    } catch (error) {
      this.close(`the adapter could not be written to: ${error instanceof Error ? error.message : String(error)}`);
      throw this.ended;
    }
  }

  private async read(): Promise<void> {
    const reader = this.stream.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        if (isFields(value)) {
          this.receive(value);
        }
      }
    } catch {
      // A stream that failed has ended, as one that closed has.
    } finally {
      this.close();
    }
  }

  private receive(message: Fields): void {
    const method = typeof message.method === "string" ? message.method : undefined;
    const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : undefined;
    const params = isFields(message.params) ? message.params : {};
    if (method && id !== undefined) {
      void this.answer(id, method, params);
      return;
    }
    if (method) {
      this.handlers.notification(method, params);
      return;
    }
    if (id === undefined) {
      return;
    }
    const waiting = this.pending.get(id);
    this.pending.delete(id);
    if (!waiting) {
      return;
    }
    if (isFields(message.error)) {
      const { code, message: text, data } = message.error;
      waiting.reject(
        new RequestError(
          typeof code === "number" ? code : INTERNAL_ERROR,
          typeof text === "string" ? text : "error",
          data,
        ),
      );
      return;
    }
    waiting.resolve(message.result);
  }

  private async answer(id: Id, method: string, params: Fields): Promise<void> {
    try {
      const result = await this.handlers.request(method, params);
      await this.write({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (error) {
      const code = error instanceof RequestError ? error.code : INTERNAL_ERROR;
      const text = error instanceof Error ? error.message : String(error);
      await this.write({ jsonrpc: "2.0", id, error: { code, message: text } }).catch(() => {});
    }
  }
}

/** The error an unhandled method of the adapter's is answered with. */
export function methodNotFound(method: string): RequestError {
  return new RequestError(METHOD_NOT_FOUND, `Method not found: ${method}`);
}
