/**
 * A request and a response for the open route, with nothing doubled.
 *
 * Written once because two test files drive `a2aOpenHttpHandler` the same way,
 * and a second copy of a fixture is the copy that quietly stops matching what
 * the gateway hands a route. The handler under test is the production one; what
 * is supplied here is what a socket supplies, and no more.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "../../agents/session-input/types.js";
import { receiveA2aPeerMessage } from "../conversation/ingress.js";
import type { A2aConversationOutput } from "../conversation/reply-source.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { a2aOpenHttpHandler, configureA2aOpenRoute } from "../http/open-route.js";
import { openA2aContext } from "../store/contexts.js";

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

export async function call(options: {
  method: string;
  url: string;
  body?: string;
}): Promise<Captured & { owned: boolean }> {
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

/** What a lit route's two doubles recorded and will say next. */
export type LitOpenRoute = {
  /** Every turn the REAL ingress handed the session-input queue. */
  delivered: DeliverSessionInputParams[];
  /** What the scripted transcript yields on the NEXT stream. Assign to change it. */
  script: A2aConversationOutput[];
  /**
   * How long, in ms, the agent thinks before the script is yielded. The clock starts when
   * the reply watcher begins waiting for the agent, not when a test sets this, so the time
   * the request takes to get there is never taken out of the thinking: a promise started
   * before the request lost that time, and on a slow runner lost the keep-alives with it.
   */
  thinkMs?: number;
  /** Every chat a cancel asked the native side to stop the turn in. */
  stopped: string[];
  /** Thrown by the transcript watcher, which is a fault in this process mid-stream. */
  fault?: Error;
};

let litSessions = 0;

/**
 * Light the open exchange for one test, the way the gateway does where it
 * registers the route, with the two edges of the process doubled and NOTHING
 * between them.
 *
 * The session-input queue would start a model turn and the transcript watcher
 * would wait for one, so those two are doubles. The ingress, the reply stream,
 * the projection, every store writer and the SDK's framing are production code.
 * `admitContext` writes a REAL row: a context that merely looks like one is how
 * a guard ends up tested against a conversation the store has never heard of.
 *
 * The caller owns `resetA2aOpenRouteForTests()` in its `afterEach`.
 */
export function lightOpenRouteForTest(options?: { keepAliveMs?: number }): LitOpenRoute {
  const lit: LitOpenRoute = { delivered: [], script: [{ kind: "settled", reason: "turn_settled" }], stopped: [] };
  configureA2aOpenRoute({
    admitContext: async ({ call: admitted, peerContextId }) =>
      await openA2aContext({
        grantId: admitted.grantId,
        role: "server",
        peerContextId,
        localSessionKey: `agent:${admitted.localAgentId}:a2a:lit-${(litSessions += 1)}`,
        localAgentId: admitted.localAgentId,
        returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
      }),
    receiveMessage: (inbound, deps) =>
      receiveA2aPeerMessage(inbound, {
        ...deps,
        deliverSessionInput: async (params: DeliverSessionInputParams): Promise<DeliverSessionInputResult> => {
          lit.delivered.push(params);
          return { deliveryId: `delivery-${lit.delivered.length}`, status: "queued" };
        },
      }),
    watchReplies: async function* scripted() {
      if (lit.thinkMs) {
        await new Promise<void>((resolve) => setTimeout(resolve, lit.thinkMs));
      }
      if (lit.fault) {
        throw lit.fault;
      }
      for (const output of lit.script) {
        yield output;
      }
    },
    markLeaf: () => "entry-0",
    stopLocalTurn: (localSessionKey) => {
      lit.stopped.push(localSessionKey);
      return true;
    },
    ...(options?.keepAliveMs ? { keepAliveMs: options.keepAliveMs } : {}),
  });
  return lit;
}
