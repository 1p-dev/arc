/**
 * Characterisation pins for the v4 internal event bus (chunk 17, series 17a).
 *
 * Every internal producer (mediator, agent runner, sub-flow runner, timer
 * sweep, webhook receiver) publishes here and the dispatcher is the only
 * subscriber, so the emitter identity IS the wiring: two emitters means the
 * dispatcher never wakes and a suspended run waits forever with nothing in the
 * log. That is why the emitter is stashed off the module in the first place.
 *
 * Nothing pinned `getInternalBus` or `bindEventBus` before this; `publishEvent`
 * was only observed through suites that subscribe to the bus for another
 * purpose.
 *
 * The subject is `runtime/src/flowdown/runtime/event-bus.ts`; plugin modules
 * reach it through the `player-one/plugin-sdk/player-one-flowdown` seam. The two-graph
 * proof for the shared emitter is
 * `runtime/src/plugin-sdk/player-one-flowdown.plugin-graph-singleton.test.ts`.
 */

import type { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  bindEventBus,
  getInternalBus,
  publishEvent,
} from "../../runtime/src/flowdown/runtime/event-bus.js";
import type { FlowEvent } from "../../runtime/src/flowdown/runtime/types.js";

const BUS_EVENT = "runtime_v4.event";

afterEach(() => {
  getInternalBus().removeAllListeners(BUS_EVENT);
  bindEventBus(null as never);
});

function collect(bus: EventEmitter): { event: FlowEvent }[] {
  const seen: { event: FlowEvent }[] = [];
  bus.on(BUS_EVENT, (payload: { event: FlowEvent }) => seen.push(payload));
  return seen;
}

describe("getInternalBus", () => {
  it("is one emitter for the life of the process", () => {
    expect(getInternalBus()).toBe(getInternalBus());
  });

  it("raises the listener ceiling above the default ten", () => {
    // Every v4 module that subscribes adds a listener; the node default of 10
    // would print a leak warning as the runtime grows.
    expect(getInternalBus().getMaxListeners()).toBe(50);
  });
});

describe("publishEvent", () => {
  it("emits the event to bus subscribers under the runtime_v4.event name", () => {
    const seen = collect(getInternalBus());
    const published = publishEvent({
      type: "ask.completed",
      source: "internal:mediator",
      payload: { answer: "yes" },
      correlationId: "ask_1",
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].event).toBe(published);
  });

  it("returns the event it published, with a generated id and timestamp", () => {
    const before = Date.now();
    const event = publishEvent({
      type: "timer.fired",
      source: "run:run_1",
      payload: { waitId: "wait_1" },
    });

    expect(event.id).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(event.type).toBe("timer.fired");
    expect(event.source).toBe("run:run_1");
    expect(event.payload).toEqual({ waitId: "wait_1" });
    const when = Date.parse(event.when);
    expect(when).toBeGreaterThanOrEqual(before);
    expect(when).toBeLessThanOrEqual(Date.now());
  });

  it("gives every event its own id", () => {
    const one = publishEvent({ type: "a", source: "s", payload: {} });
    const two = publishEvent({ type: "a", source: "s", payload: {} });
    expect(two.id).not.toBe(one.id);
  });

  it("leaves correlationId undefined for an emit-style event", () => {
    const event = publishEvent({ type: "channel.message", source: "channel:telegram", payload: {} });
    expect(event.correlationId).toBeUndefined();
  });

  it("does not clone the payload: the caller's object is what subscribers see", () => {
    const payload = { nested: { value: 1 } };
    const seen = collect(getInternalBus());
    publishEvent({ type: "a", source: "s", payload });
    expect(seen[0].event.payload).toBe(payload);
  });
});

describe("a failing subscriber never breaks the publisher", () => {
  it("swallows the throw and answers with the event anyway", () => {
    const bus = getInternalBus();
    bus.on(BUS_EVENT, () => {
      throw new Error("dispatcher exploded");
    });

    let event: FlowEvent | undefined;
    expect(() => {
      event = publishEvent({ type: "ask.timeout", source: "internal:sweep", payload: {} });
    }).not.toThrow();
    expect(event?.type).toBe("ask.timeout");
  });

  it("reports the failure through the bound api logger", () => {
    const warn = vi.fn();
    bindEventBus({ logger: { warn } } as never);
    getInternalBus().on(BUS_EVENT, () => {
      throw new Error("dispatcher exploded");
    });

    publishEvent({ type: "ask.timeout", source: "internal:sweep", payload: {} });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("dispatcher exploded");
    expect(String(warn.mock.calls[0][0])).toContain("[runtime eventBus]");
  });

  it("is silent, not broken, when no api has been bound", () => {
    // Control for the case above: the same throw with no logger must still be
    // swallowed, which is what makes publish safe before boot completes.
    getInternalBus().on(BUS_EVENT, () => {
      throw new Error("dispatcher exploded");
    });
    expect(() =>
      publishEvent({ type: "ask.timeout", source: "internal:sweep", payload: {} }),
    ).not.toThrow();
  });

  it("does not warn when the publish succeeds", () => {
    const warn = vi.fn();
    bindEventBus({ logger: { warn } } as never);
    publishEvent({ type: "ask.completed", source: "internal:mediator", payload: {} });
    expect(warn).not.toHaveBeenCalled();
  });
});
