import { afterEach, describe, expect, it, vi } from "vitest";

import {
  EARLY_CHAT_OPEN_MAX_BUFFERED_EVENTS,
  EARLY_CHAT_OPEN_TTL_MS,
  acquireSessionMessageSubscriptionLease,
  beginEarlyChatOpen,
  claimEarlyChatOpen,
  releaseSessionMessageSubscription,
} from "./chatOpenCoordinator";
import type { ConnectionStatus, ResponseFrame } from "./types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function response(id: string, ok = true): ResponseFrame {
  return {
    type: "res",
    id,
    ok,
    payload: ok ? { subscribed: true } : undefined,
    ...(!ok ? { error: { code: "FAILED", message: "failed" } } : {}),
  };
}

class CoordinatorGateway {
  status: ConnectionStatus = "connected";
  features = { methods: ["sessions.messages.open"], events: [] };
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly opens = new Map<string, ReturnType<typeof deferred<ResponseFrame>>>();
  listenerPresentWhenOpenStarted = false;

  private readonly eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
  private readonly statusHandlers = new Set<(status: ConnectionStatus) => void>();

  request = vi.fn((method: string, params: Record<string, unknown> = {}) => {
    this.requests.push({ method, params });
    if (method === "sessions.messages.open") {
      this.listenerPresentWhenOpenStarted =
        (this.eventHandlers.get("session.message")?.size ?? 0) > 0;
      const key = String(params.key);
      const flight = deferred<ResponseFrame>();
      this.opens.set(key, flight);
      return flight.promise;
    }
    return Promise.resolve(response(`response-${this.requests.length}`));
  });

  on(event: string, handler: (payload: unknown) => void): () => void {
    let handlers = this.eventHandlers.get(event);
    if (!handlers) {
      handlers = new Set();
      this.eventHandlers.set(event, handlers);
    }
    handlers.add(handler);
    return () => handlers?.delete(handler);
  }

  onStatus(handler: (status: ConnectionStatus) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  emit(event: string, payload: unknown): void {
    for (const handler of this.eventHandlers.get(event) ?? []) handler(payload);
  }

  emitStatus(status: ConnectionStatus): void {
    this.status = status;
    for (const handler of this.statusHandlers) handler(status);
  }

  listenerCount(event: string): number {
    return this.eventHandlers.get(event)?.size ?? 0;
  }

  calls(method: string): Array<{ method: string; params: Record<string, unknown> }> {
    return this.requests.filter((request) => request.method === method);
  }
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("chat open coordinator", () => {
  it("starts once, listens before the request and hands buffered events over in order", async () => {
    const gateway = new CoordinatorGateway();
    const key = "agent:main:aa:early-open";

    expect(beginEarlyChatOpen(gateway, key)).toEqual(expect.any(Function));
    expect(beginEarlyChatOpen(gateway, key)).toEqual(expect.any(Function));
    expect(gateway.listenerPresentWhenOpenStarted).toBe(true);
    expect(gateway.calls("sessions.messages.open")).toHaveLength(1);

    gateway.emit("session.message", { sessionKey: key, messageSeq: 2 });
    gateway.emit("session.message", { sessionKey: key, messageSeq: 3 });
    gateway.opens.get(key)!.resolve(response("open"));

    const claim = claimEarlyChatOpen(gateway, key);
    expect(claim).not.toBeNull();
    expect(claimEarlyChatOpen(gateway, key)).toBeNull();
    expect(gateway.listenerCount("session.message")).toBe(0);
    expect(claim?.takeBufferedEvents()).toEqual([
      { sessionKey: key, messageSeq: 2 },
      { sessionKey: key, messageSeq: 3 },
    ]);
    expect(claim?.takeBufferedEvents()).toEqual([]);
    await expect(claim?.response).resolves.toEqual(response("open"));
    expect(gateway.calls("sessions.messages.unsubscribe")).toHaveLength(0);

    claim?.release();
    await flushPromises();
    expect(gateway.calls("sessions.messages.unsubscribe")).toEqual([
      { method: "sessions.messages.unsubscribe", params: { key } },
    ]);
  });

  it("abandons a superseded destination without disturbing the latest one", async () => {
    const gateway = new CoordinatorGateway();
    const firstKey = "agent:main:aa:first";
    const secondKey = "agent:main:aa:second";

    beginEarlyChatOpen(gateway, firstKey);
    beginEarlyChatOpen(gateway, secondKey);
    expect(gateway.calls("sessions.messages.open")).toHaveLength(2);
    expect(claimEarlyChatOpen(gateway, firstKey)).toBeNull();

    gateway.opens.get(firstKey)!.resolve(response("first"));
    await flushPromises();
    expect(gateway.calls("sessions.messages.unsubscribe")).toEqual([
      { method: "sessions.messages.unsubscribe", params: { key: firstKey } },
    ]);

    const secondClaim = claimEarlyChatOpen(gateway, secondKey);
    expect(secondClaim?.sessionKey).toBe(secondKey);
    gateway.opens.get(secondKey)!.resolve(response("second"));
    secondClaim?.release();
    await flushPromises();
    expect(gateway.calls("sessions.messages.unsubscribe")).toEqual([
      { method: "sessions.messages.unsubscribe", params: { key: firstKey } },
      { method: "sessions.messages.unsubscribe", params: { key: secondKey } },
    ]);
  });

  it("does not let stale cleanup unsubscribe a newer mounted listener", async () => {
    const gateway = new CoordinatorGateway();
    const key = "agent:main:aa:remounted";

    beginEarlyChatOpen(gateway, key);
    const oldFlight = gateway.opens.get(key)!;
    const releaseOldMount =
      acquireSessionMessageSubscriptionLease(gateway, key);
    const oldClaim = claimEarlyChatOpen(gateway, key);
    releaseOldMount();
    oldClaim?.release();

    const releaseNewMount =
      acquireSessionMessageSubscriptionLease(gateway, key);
    oldFlight.resolve(response("old"));
    await flushPromises();
    expect(gateway.calls("sessions.messages.unsubscribe")).toHaveLength(0);

    releaseNewMount();
    releaseSessionMessageSubscription(gateway, key);
    expect(gateway.calls("sessions.messages.unsubscribe")).toEqual([
      { method: "sessions.messages.unsubscribe", params: { key } },
    ]);
  });

  it("cleans up an abandoned unsuccessful atomic open when it is unowned", async () => {
    const gateway = new CoordinatorGateway();
    const key = "agent:main:aa:unsuccessful";

    const cancel = beginEarlyChatOpen(gateway, key);
    cancel?.();
    gateway.opens.get(key)!.resolve(response("unsuccessful", false));
    await flushPromises();

    expect(gateway.calls("sessions.messages.unsubscribe")).toEqual([
      { method: "sessions.messages.unsubscribe", params: { key } },
    ]);
  });

  it("preserves a failed early request for the mounted chat to handle once", async () => {
    const gateway = new CoordinatorGateway();
    const key = "agent:main:aa:failed";

    beginEarlyChatOpen(gateway, key);
    const claim = claimEarlyChatOpen(gateway, key);
    const failure = new Error("atomic open failed");
    gateway.opens.get(key)!.reject(failure);

    await expect(claim?.response).rejects.toBe(failure);
    expect(gateway.calls("sessions.messages.open")).toHaveLength(1);
    claim?.release();
    await flushPromises();
  });

  it("drops a disconnected flight without sending cleanup on a newer connection", async () => {
    const gateway = new CoordinatorGateway();
    const key = "agent:main:aa:disconnected";

    beginEarlyChatOpen(gateway, key);
    gateway.emitStatus("reconnecting");
    gateway.opens.get(key)!.reject(new Error("Disconnected"));
    await flushPromises();

    expect(claimEarlyChatOpen(gateway, key)).toBeNull();
    expect(gateway.listenerCount("session.message")).toBe(0);
    gateway.emitStatus("connected");
    await flushPromises();
    expect(gateway.calls("sessions.messages.unsubscribe")).toHaveLength(0);
  });

  it("lets the mounted listener clean up a replacement connection", async () => {
    const gateway = new CoordinatorGateway();
    const key = "agent:main:aa:claimed-disconnect";

    beginEarlyChatOpen(gateway, key);
    const releaseMount =
      acquireSessionMessageSubscriptionLease(gateway, key);
    const claim = claimEarlyChatOpen(gateway, key);
    gateway.emitStatus("reconnecting");
    gateway.emitStatus("connected");
    releaseMount();
    claim?.release();
    releaseSessionMessageSubscription(gateway, key);
    await flushPromises();

    expect(gateway.listenerCount("session.message")).toBe(0);
    expect(gateway.calls("sessions.messages.unsubscribe")).toEqual([
      { method: "sessions.messages.unsubscribe", params: { key } },
    ]);
  });

  it("expires an unclaimed flight and bounds its temporary event buffer", async () => {
    vi.useFakeTimers();
    const gateway = new CoordinatorGateway();
    const key = "agent:main:aa:bounded";

    beginEarlyChatOpen(gateway, key);
    for (let seq = 1; seq <= EARLY_CHAT_OPEN_MAX_BUFFERED_EVENTS + 1; seq += 1) {
      gateway.emit("session.message", { sessionKey: key, messageSeq: seq });
    }
    const claim = claimEarlyChatOpen(gateway, key);
    expect(claim?.bufferGap).toBe(true);
    expect(claim?.takeBufferedEvents()).toHaveLength(EARLY_CHAT_OPEN_MAX_BUFFERED_EVENTS);
    gateway.opens.get(key)!.resolve(response("bounded"));
    claim?.release();
    await flushPromises();

    const expiringKey = "agent:main:aa:expiring";
    beginEarlyChatOpen(gateway, expiringKey);
    gateway.opens.get(expiringKey)!.resolve(response("expiring"));
    await vi.advanceTimersByTimeAsync(EARLY_CHAT_OPEN_TTL_MS);
    await flushPromises();

    expect(claimEarlyChatOpen(gateway, expiringKey)).toBeNull();
    expect(gateway.calls("sessions.messages.unsubscribe")).toEqual(
      expect.arrayContaining([
        { method: "sessions.messages.unsubscribe", params: { key: expiringKey } },
      ]),
    );
  });
});
