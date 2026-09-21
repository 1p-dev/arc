/**
 * A request and a response for the open route, with nothing doubled.
 *
 * Written once because two test files drive `a2aOpenHttpHandler` the same way,
 * and a second copy of a fixture is the copy that quietly stops matching what
 * the gateway hands a route. The handler under test is the production one; what
 * is supplied here is what a socket supplies, and no more.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { a2aOpenHttpHandler } from "../http/open-route.js";

/** A response that records what a handler wrote, with nothing doubled. */
export type Captured = { status: number; headers: Record<string, unknown>; body: string; ended: boolean };

export function captureResponse(): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, headers: {}, body: "", ended: false };
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: unknown) {
      captured.headers[name.toLowerCase()] = value;
    },
    writeHead(status: number, headers?: Record<string, unknown>) {
      captured.status = status;
      for (const [name, value] of Object.entries(headers ?? {})) {
        captured.headers[name.toLowerCase()] = value;
      }
      (this as { headersSent: boolean }).headersSent = true;
      return this;
    },
    write(chunk: string) {
      captured.body += chunk;
      return true;
    },
    end(chunk?: string) {
      if (chunk) {
        captured.body += chunk;
      }
      captured.ended = true;
      return this;
    },
    on() {
      return this;
    },
  } as unknown as ServerResponse;
  return { res, captured };
}

/** A request with a body, as the gateway would hand one to a route. */
export function request(options: { method: string; url: string; body?: string }): IncomingMessage {
  const body = options.body ?? "";
  const chunks: Buffer[] = body ? [Buffer.from(body, "utf8")] : [];
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  const req = {
    method: options.method,
    url: options.url,
    headers: { host: "acme.example", "content-type": "application/json" },
    on(event: string, listener: (arg?: unknown) => void) {
      (listeners[event] ??= []).push(listener);
      // Deliver synchronously on the next tick, which is what a body already
      // buffered by the gateway looks like to a reader.
      if (event === "end") {
        queueMicrotask(() => {
          for (const chunk of chunks) {
            for (const dataListener of listeners.data ?? []) {
              dataListener(chunk);
            }
          }
          listener();
        });
      }
      return this;
    },
  } as unknown as IncomingMessage;
  return req;
}

export async function call(options: { method: string; url: string; body?: string }): Promise<Captured & { owned: boolean }> {
  const { res, captured } = captureResponse();
  const owned = await a2aOpenHttpHandler(request(options), res);
  return { ...captured, owned };
}

/**
 * One field of one parsed frame, or a failure that says WHICH was missing.
 *
 * `(frames[1]?.statusUpdate as T).status` throws a bare TypeError when the frame
 * is not there, which names neither the frame nor the field. A red test should
 * say what it did not find.
 */
export function fieldOf<T>(frames: ReadonlyArray<Record<string, unknown>>, index: number, key: string): T {
  const value = frames[index]?.[key];
  if (value === undefined || value === null) {
    throw new Error(`frame ${index} of ${frames.length} has no "${key}": ${JSON.stringify(frames[index])}`);
  }
  return value as T;
}
