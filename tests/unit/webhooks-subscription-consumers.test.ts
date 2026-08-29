/**
 * Unit tests — subscription consumer dispatch.
 *
 * Pure-function tests for the callback registry + fireConsumer switch.
 * Does NOT touch the DB (subscriptions.ts CRUD is exercised by the
 * smoke + e2e paths, not unit tests). The publishEvent dependency is
 * stubbed by mocking the eventBus module via vi.mock.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  consumerKey,
  fireConsumer,
  listRegisteredCallbacks,
  parseConsumer,
  registerSubscriptionCallback,
  unregisterCallbacksWithPrefix,
  type Consumer,
} from "../../easyclaw/src/flowdown/ingress/subscription-consumers.js";

// publishEvent is called by the "event" consumer kind. Mock it so we
// can assert it was called without needing the real event bus.
const publishEventMock = vi.fn();
vi.mock("../../easyclaw/src/flowdown/runtime/event-bus.js", () => ({
  publishEvent: (...args: unknown[]) => publishEventMock(...args),
}));

describe("subscription consumers", () => {
  beforeEach(() => {
    __testing.clear();
    publishEventMock.mockReset();
  });
  afterEach(() => {
    __testing.clear();
  });

  describe("registerSubscriptionCallback", () => {
    it("registers a handler under an id and returns an unregister fn", () => {
      const fn = vi.fn();
      const off = registerSubscriptionCallback("h1", fn);
      expect(listRegisteredCallbacks()).toEqual(["h1"]);
      off();
      expect(listRegisteredCallbacks()).toEqual([]);
    });

    it("last writer wins when re-registering the same id", () => {
      const fn1 = vi.fn();
      const fn2 = vi.fn();
      registerSubscriptionCallback("h1", fn1);
      registerSubscriptionCallback("h1", fn2);
      // listRegisteredCallbacks contains the id once; the registered fn
      // is fn2, verified below by firing.
      expect(listRegisteredCallbacks()).toEqual(["h1"]);
    });

    it("the unregister fn is a no-op if a later writer replaced the handler", async () => {
      const fn1 = vi.fn();
      const fn2 = vi.fn();
      const off1 = registerSubscriptionCallback("h1", fn1);
      registerSubscriptionCallback("h1", fn2);
      off1();
      // h1 is still registered (fn2's slot), off1 only removes if the
      // current slot is still fn1.
      expect(listRegisteredCallbacks()).toEqual(["h1"]);
      const r = await fireConsumer(null, { kind: "callback", id: "h1" }, FIRE_ARGS);
      expect(r.ok).toBe(true);
      expect(fn2).toHaveBeenCalledOnce();
      expect(fn1).not.toHaveBeenCalled();
    });

    it("rejects empty id or non-function fn", () => {
      expect(() => registerSubscriptionCallback("", vi.fn())).toThrow(/id is required/);
      // @ts-expect-error: deliberate type violation
      expect(() => registerSubscriptionCallback("h", "not a function")).toThrow(/must be a function/);
    });
  });

  describe("fireConsumer kind=callback", () => {
    it("calls the registered handler with the payload", async () => {
      const fn = vi.fn();
      registerSubscriptionCallback("h1", fn);
      const r = await fireConsumer(null, { kind: "callback", id: "h1" }, FIRE_ARGS);
      expect(r).toEqual({ ok: true });
      expect(fn).toHaveBeenCalledWith(FIRE_ARGS);
    });

    it("returns ok:false when no handler is registered for the id", async () => {
      const r = await fireConsumer(null, { kind: "callback", id: "missing" }, FIRE_ARGS);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/no callback registered/);
    });

    it("returns ok:false when the handler throws (and does not bubble)", async () => {
      registerSubscriptionCallback("boom", () => {
        throw new Error("kaboom");
      });
      const r = await fireConsumer(null, { kind: "callback", id: "boom" }, FIRE_ARGS);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/callback_threw: kaboom/);
    });

    it("awaits async handlers", async () => {
      let saw: unknown = null;
      registerSubscriptionCallback("async-h", async (args) => {
        await new Promise((r) => setTimeout(r, 5));
        saw = args.payload;
      });
      const r = await fireConsumer(null, { kind: "callback", id: "async-h" }, FIRE_ARGS);
      expect(r.ok).toBe(true);
      expect(saw).toBe(FIRE_ARGS.payload);
    });
  });

  describe("fireConsumer kind=event", () => {
    it("publishes a topic.<topic> event with the payload", async () => {
      const r = await fireConsumer(null, { kind: "event", topic: "oauth.callback" }, FIRE_ARGS);
      expect(r).toEqual({ ok: true });
      expect(publishEventMock).toHaveBeenCalledOnce();
      const arg = publishEventMock.mock.calls[0]?.[0];
      expect(arg).toMatchObject({
        type: "topic.oauth.callback",
        source: "subscription:webhook",
      });
      expect(arg.payload).toMatchObject({ trigger: FIRE_ARGS.trigger });
    });

    it("returns ok:false when publish throws", async () => {
      publishEventMock.mockImplementationOnce(() => { throw new Error("bus down"); });
      const r = await fireConsumer(null, { kind: "event", topic: "x" }, FIRE_ARGS);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/publish_failed: bus down/);
    });
  });

  describe("consumerKey + parseConsumer", () => {
    it("round-trips callback consumers", () => {
      const c: Consumer = { kind: "callback", id: "abc" };
      expect(consumerKey(c)).toBe("callback:abc");
      expect(parseConsumer(JSON.stringify(c))).toEqual(c);
    });

    it("round-trips event consumers", () => {
      const c: Consumer = { kind: "event", topic: "ttt" };
      expect(consumerKey(c)).toBe("event:ttt");
      expect(parseConsumer(JSON.stringify(c))).toEqual(c);
    });

    it("rejects malformed JSON", () => {
      expect(() => parseConsumer("not json")).toThrow();
    });

    it("rejects unknown kinds", () => {
      expect(() => parseConsumer(JSON.stringify({ kind: "weird" }))).toThrow(/invalid consumer/);
    });
  });

  describe("unregisterCallbacksWithPrefix", () => {
    it("removes only matching ids and returns the count", () => {
      registerSubscriptionCallback("plugin-a:one", vi.fn());
      registerSubscriptionCallback("plugin-a:two", vi.fn());
      registerSubscriptionCallback("plugin-b:one", vi.fn());
      const removed = unregisterCallbacksWithPrefix("plugin-a:");
      expect(removed).toBe(2);
      expect(listRegisteredCallbacks().sort()).toEqual(["plugin-b:one"]);
    });
  });
});

const FIRE_ARGS = {
  reason: "webhook_received",
  trigger: { kind: "webhook", name: "test-name" },
  payload: { webhook: { headers: {}, bodyRaw: "hi", sourceIp: "127.0.0.1" } },
};
