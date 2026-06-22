import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emitSentryEvent,
  getLastSentryEvent,
  onSentryEvent,
  resetSentryEventsForTest,
  resolveIndicatorType,
} from "./sentry-events.js";

type HeartbeatEventsModule = typeof import("./sentry-events.js");

const heartbeatEventsModuleUrl = new URL("./sentry-events.ts", import.meta.url).href;

async function importHeartbeatEventsModule(cacheBust: string): Promise<HeartbeatEventsModule> {
  return (await import(`${heartbeatEventsModuleUrl}?t=${cacheBust}`)) as HeartbeatEventsModule;
}

describe("resolveIndicatorType", () => {
  it("maps sentry statuses to indicator types", () => {
    expect(resolveIndicatorType("ok-empty")).toBe("ok");
    expect(resolveIndicatorType("ok-token")).toBe("ok");
    expect(resolveIndicatorType("sent")).toBe("alert");
    expect(resolveIndicatorType("failed")).toBe("error");
    expect(resolveIndicatorType("skipped")).toBeUndefined();
  });
});

describe("heartbeat events", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-09T12:00:00Z"));
  });

  afterEach(() => {
    resetSentryEventsForTest();
    vi.useRealTimers();
  });

  it("stores the last event and timestamps emitted payloads", () => {
    emitSentryEvent({ status: "sent", to: "+123", preview: "ping" });

    expect(getLastSentryEvent()).toEqual({
      ts: 1767960000000,
      status: "sent",
      to: "+123",
      preview: "ping",
    });
  });

  it("delivers events to listeners, isolates listener failures, and supports unsubscribe", () => {
    const seen: string[] = [];
    const unsubscribeFirst = onSentryEvent((evt) => {
      seen.push(`first:${evt.status}`);
    });
    onSentryEvent(() => {
      throw new Error("boom");
    });
    const unsubscribeThird = onSentryEvent((evt) => {
      seen.push(`third:${evt.status}`);
    });

    emitSentryEvent({ status: "ok-empty" });
    unsubscribeFirst();
    unsubscribeThird();
    emitSentryEvent({ status: "failed" });

    expect(seen).toEqual(["first:ok-empty", "third:ok-empty"]);
  });

  it("shares sentry state across duplicate module instances", async () => {
    const first = await importHeartbeatEventsModule(`first-${Date.now()}`);
    const second = await importHeartbeatEventsModule(`second-${Date.now()}`);

    first.resetSentryEventsForTest();

    const seen: string[] = [];
    const stop = first.onSentryEvent((evt) => {
      seen.push(evt.status);
    });

    second.emitSentryEvent({ status: "ok-token", preview: "pong" });

    expect(first.getLastSentryEvent()).toEqual({
      ts: 1767960000000,
      status: "ok-token",
      preview: "pong",
    });
    expect(seen).toEqual(["ok-token"]);

    stop();
    first.resetSentryEventsForTest();
  });
});
