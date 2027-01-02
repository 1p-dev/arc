/**
 * The websocket counters: per method, per broadcast event and per connection,
 * in fixed memory, with the write callback only on a sampled send.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGatewayBroadcaster } from "../gateway/server-broadcast.js";
import type { GatewayWsClient } from "../gateway/server/ws-types.js";
import { OVERFLOW_SERIES_NAME } from "./queue-metrics.js";
import {
  __testing,
  closeWsConnectionStats,
  countWsFrameOut,
  FLUSH_SAMPLE_EVERY,
  logSafeRequestId,
  MAX_SLOW_CALL_LINES_PER_WINDOW,
  MAX_WS_METHOD_SERIES,
  MAX_WS_TRACKED_CONNECTIONS,
  openWsConnectionStats,
  readWsWindows,
  recordWsFanout,
  recordWsFlush,
  recordWsHandler,
  recordWsSend,
  rollWsWindows,
  shouldLogSlowWsCall,
  SLOW_WS_CALL_MS,
} from "./ws-metrics.js";

beforeEach(() => {
  __testing.reset();
});

describe("ws metrics", () => {
  it("splits a method's time between handler, send and flush, and counts errors", () => {
    recordWsHandler("chat.send", 40, true);
    recordWsHandler("chat.send", 900, false);
    recordWsSend("chat.send", 0.4);
    recordWsFlush("chat.send", 12);
    const m = readWsWindows().methods.find((x) => x.method === "chat.send");
    expect(m).toMatchObject({ errors: 1 });
    expect(m?.handlerMs).toMatchObject({ count: 2, max: 900 });
    expect(m?.sendMs).toMatchObject({ count: 1, max: 0.4 });
    expect(m?.flushMs).toMatchObject({ count: 1, max: 12 });
  });

  it("caps the method map so names cannot grow it", () => {
    for (let i = 0; i < MAX_WS_METHOD_SERIES * 2; i += 1) {
      recordWsHandler(`m.${i}`, 1, true);
    }
    const methods = readWsWindows().methods;
    expect(methods.length).toBeLessThanOrEqual(MAX_WS_METHOD_SERIES + 1);
    expect(methods.find((m) => m.method === OVERFLOW_SERIES_NAME)?.handlerMs.count).toBe(MAX_WS_METHOD_SERIES);
  });

  it("samples one send in FLUSH_SAMPLE_EVERY and keeps the backlog high-water", () => {
    const stats = openWsConnectionStats("conn-1", "webchat-ui");
    let sampled = 0;
    for (let i = 0; i < FLUSH_SAMPLE_EVERY * 10; i += 1) {
      if (countWsFrameOut(stats, 100, i === 5 ? 70_000 : 0)) {
        sampled += 1;
      }
    }
    expect(sampled).toBe(10);
    expect(readWsWindows().connections[0]).toMatchObject({
      connId: "conn-1",
      msgsOut: FLUSH_SAMPLE_EVERY * 10,
      bytesOut: FLUSH_SAMPLE_EVERY * 10 * 100,
      bufferedHigh: 70_000,
    });
    rollWsWindows();
    expect(readWsWindows().connections[0]).toMatchObject({ msgsOut: 0, bufferedHigh: 0 });
    closeWsConnectionStats(stats);
    expect(readWsWindows().connectionCount).toBe(0);
  });

  it("stops tracking connections past the cap, and an untracked one costs nothing", () => {
    for (let i = 0; i < MAX_WS_TRACKED_CONNECTIONS; i += 1) {
      expect(openWsConnectionStats(`c${i}`, "x")).not.toBeNull();
    }
    const extra = openWsConnectionStats("over", "x");
    expect(extra).toBeNull();
    expect(countWsFrameOut(extra, 10, 10)).toBe(false);
    expect(readWsWindows().connectionCount).toBe(MAX_WS_TRACKED_CONNECTIONS);
  });

  it("records fan-out per event: recipients, cost, drops and slow closes", () => {
    recordWsFanout("agent", 3, 0.5, 1, 0);
    recordWsFanout("agent", 5, 0.7, 0, 1);
    const e = readWsWindows().events.find((x) => x.event === "agent");
    expect(e).toMatchObject({ dropped: 1, slowClosed: 1 });
    expect(e?.recipients).toMatchObject({ count: 2, max: 5 });
  });
});

function fakeClient(i: number, bufferedAmount = 0) {
  const socket = { bufferedAmount, send: vi.fn(), close: vi.fn() };
  const client = {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: { role: "operator", scopes: ["operator.admin"] } as unknown as GatewayWsClient["connect"],
    connId: `conn-${i}`,
    wsStats: openWsConnectionStats(`conn-${i}`, "test") ?? undefined,
  } as GatewayWsClient;
  return { client, socket };
}

describe("logSafeRequestId", () => {
  it("keeps a plain id and replaces anything that could break or forge a log line", () => {
    expect(logSafeRequestId("req-42")).toBe("req-42");
    expect(logSafeRequestId("a\n[gateway] forged line")).toBe("a?[gateway]?forged?line");
    expect(logSafeRequestId("tab\tand\u0007bell")).toBe("tab?and?bell");
    expect(logSafeRequestId("x".repeat(100))).toHaveLength(64);
    expect(logSafeRequestId(7)).toBe("7");
  });
});

describe("slow calls", () => {
  it("gives a slow call its own line within a per-window budget, and counts the rest", () => {
    expect(shouldLogSlowWsCall(SLOW_WS_CALL_MS - 1)).toBe(false);
    let logged = 0;
    for (let i = 0; i < MAX_SLOW_CALL_LINES_PER_WINDOW + 30; i += 1) {
      if (shouldLogSlowWsCall(16_000)) {
        logged += 1;
      }
    }
    expect(logged).toBe(MAX_SLOW_CALL_LINES_PER_WINDOW);
    expect(rollWsWindows().slowCallsSuppressed).toBe(30);
    expect(shouldLogSlowWsCall(16_000)).toBe(true);
  });
});

describe("broadcast fan-out under a burst", () => {
  it("counts every recipient, never takes a write callback, and stays cheap per send", () => {
    const clients = Array.from({ length: 50 }, (_, i) => fakeClient(i));
    const { broadcast } = createGatewayBroadcaster({ clients: new Set(clients.map((c) => c.client)) });
    const events = 2_000;
    const payload = { sessionKey: "agent:main:main", delta: "x".repeat(64) };

    // The same burst with and without the counters is not separable here, so the
    // bound is on the whole send path: serialization, scope checks, 50 sends
    // and the counters, per recipient.
    const startedAt = performance.now();
    for (let i = 0; i < events; i += 1) {
      broadcast("agent", payload);
    }
    const perSendUs = ((performance.now() - startedAt) * 1000) / (events * clients.length);

    const fanout = readWsWindows().events.find((e) => e.event === "agent");
    expect(fanout?.recipients).toMatchObject({ count: events, max: 50, p50: 50 });
    expect(readWsWindows().connections[0]?.msgsOut).toBe(events);
    for (const { socket } of clients) {
      expect(socket.send).toHaveBeenCalledTimes(events);
      // A broadcast never passes the write callback: only a sampled response does.
      expect(socket.send.mock.calls.flat().some((arg) => typeof arg === "function")).toBe(false);
    }
    expect(perSendUs).toBeLessThan(20);
  });

  it("counts a dropped event and a slow consumer's close", () => {
    const slow = fakeClient(1, 60 * 1024 * 1024);
    const fine = fakeClient(2);
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([slow.client, fine.client]) });
    broadcast("system.resources.pressure", {}, { dropIfSlow: true });
    broadcast("sessions.changed", {});
    const events = readWsWindows().events;
    expect(events.find((e) => e.event === "system.resources.pressure")).toMatchObject({ dropped: 1, slowClosed: 0 });
    expect(events.find((e) => e.event === "sessions.changed")).toMatchObject({ dropped: 0, slowClosed: 1 });
    expect(slow.socket.close).toHaveBeenCalledWith(1008, "slow consumer");
  });
});
