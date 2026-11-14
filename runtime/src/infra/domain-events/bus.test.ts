import { beforeEach, describe, expect, it, vi } from "vitest";
import * as busModule from "./bus.js";
import type { DomainEvent } from "./types.js";

// The bus keeps its sinks, subscribers and background chain on a shared
// `globalThis` slot so the plugin loader's second evaluation lands on the same
// bus. That slot survives `vi.resetModules()`, so a fresh module instance is
// not a fresh bus: each case empties the real one instead.
function freshBus(): typeof busModule {
  busModule.resetDomainEventBusForTests();
  return busModule;
}

const event = {
  type: "workspace.updated",
  entityId: "ws-a",
  workspaceId: "ws-a",
} as unknown as DomainEvent;

describe("publishDomainEvent subscriber delivery", () => {
  beforeEach(() => {
    busModule.resetDomainEventBusForTests();
  });

  it("notifies subscribers when no background sink is registered", async () => {
    const bus = freshBus();
    const seen: DomainEvent[] = [];
    bus.subscribeDomainEvents((e) => seen.push(e));

    await bus.publishDomainEvent(event);

    // Delivery used to be gated on a background sink existing, which coupled
    // the workspace watcher's registration path to an unrelated subsystem.
    expect(seen).toHaveLength(1);
    expect(seen[0]?.entityId).toBe("ws-a");
  });

  it("notifies subscribers alongside inline and background sinks", async () => {
    const bus = freshBus();
    const order: string[] = [];
    bus.registerDomainEventSink({
      name: "inline",
      handle: async () => {
        order.push("inline");
      },
    });
    bus.registerDomainEventSink({
      name: "bg",
      mode: "background",
      handle: async () => {
        order.push("bg");
      },
    });
    bus.subscribeDomainEvents(() => order.push("subscriber"));

    await bus.publishDomainEvent(event);
    await new Promise((r) => setTimeout(r, 0));

    expect(order).toContain("subscriber");
    expect(order).toContain("inline");
    expect(order).toContain("bg");
    // The inline sink is awaited before anything else runs.
    expect(order[0]).toBe("inline");
  });

  it("keeps delivering to later subscribers when one throws", async () => {
    const bus = freshBus();
    const seen: string[] = [];
    bus.subscribeDomainEvents(() => {
      throw new Error("subscriber blew up");
    });
    bus.subscribeDomainEvents(() => seen.push("second"));

    await expect(bus.publishDomainEvent(event)).resolves.toBeUndefined();
    expect(seen).toEqual(["second"]);
  });

  it("stops delivering after unsubscribe", async () => {
    const bus = freshBus();
    const seen: string[] = [];
    const unsubscribe = bus.subscribeDomainEvents(() => seen.push("hit"));

    await bus.publishDomainEvent(event);
    unsubscribe();
    await bus.publishDomainEvent(event);

    expect(seen).toEqual(["hit"]);
  });

  it("hands every subscriber the published object itself", async () => {
    const bus = freshBus();
    const seen: DomainEvent[] = [];
    bus.subscribeDomainEvents((e) => seen.push(e));
    bus.subscribeDomainEvents((e) => seen.push(e));

    await bus.publishDomainEvent(event);

    // No copy, no reshaping: consumers read the fields the publisher set.
    expect(seen[0]).toBe(event);
    expect(seen[1]).toBe(event);
  });

  it("tolerates an unsubscribe called twice", async () => {
    const bus = freshBus();
    const seen: string[] = [];
    const unsubscribe = bus.subscribeDomainEvents(() => seen.push("hit"));
    const other = bus.subscribeDomainEvents(() => seen.push("other"));

    unsubscribe();
    unsubscribe();
    await bus.publishDomainEvent(event);

    // The second call must not splice out an unrelated subscriber by index.
    expect(seen).toEqual(["other"]);
    other();
  });
});

// ---------------------------------------------------------------------------
// Sink invocation: order, failure isolation, and the background chain.
// ---------------------------------------------------------------------------

describe("publishDomainEvent sink invocation", () => {
  beforeEach(() => {
    busModule.resetDomainEventBusForTests();
  });

  it("awaits inline sinks in registration order, before subscribers", async () => {
    const bus = freshBus();
    const order: string[] = [];
    bus.registerDomainEventSink({
      name: "first",
      handle: async () => {
        await new Promise((r) => setTimeout(r, 5));
        order.push("first");
      },
    });
    bus.registerDomainEventSink({
      name: "second",
      handle: () => {
        order.push("second");
      },
    });
    bus.subscribeDomainEvents(() => order.push("subscriber"));

    await bus.publishDomainEvent(event);

    // The store sink is inline and registered first, so a durable row exists
    // before any subscriber reacts to the event.
    expect(order).toEqual(["first", "second", "subscriber"]);
  });

  it("treats a sink with no mode as inline", async () => {
    const bus = freshBus();
    const order: string[] = [];
    // No `mode` key at all -- the `?? "inline"` default, which is what every
    // sink registered from events/init.ts except the search indexer relies on.
    bus.registerDomainEventSink({
      name: "defaulted",
      handle: () => {
        order.push("sink");
      },
    });
    bus.subscribeDomainEvents(() => order.push("subscriber"));

    await bus.publishDomainEvent(event);

    expect(order).toEqual(["sink", "subscriber"]);
  });

  it("isolates a failing inline sink and warns through the initialised logger", async () => {
    const bus = freshBus();
    const warn = vi.fn();
    bus.initializeDomainEventBus({ warn } as never);
    const order: string[] = [];
    bus.registerDomainEventSink({
      name: "broken",
      handle: async () => {
        throw new Error("sink exploded");
      },
    });
    bus.registerDomainEventSink({
      name: "healthy",
      handle: () => {
        order.push("healthy");
      },
    });
    bus.subscribeDomainEvents(() => order.push("subscriber"));

    await expect(bus.publishDomainEvent(event)).resolves.toBeUndefined();

    // A sink is best-effort: one failure must not cost the caller its write,
    // the next sink its turn, or the subscribers their notification.
    expect(order).toEqual(["healthy", "subscriber"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe("[events] sink broken failed: sink exploded");
  });

  it("survives a failing sink with no logger initialised", async () => {
    const bus = freshBus();
    bus.registerDomainEventSink({
      name: "broken",
      handle: () => {
        throw new Error("no logger here");
      },
    });

    await expect(bus.publishDomainEvent(event)).resolves.toBeUndefined();
  });

  it("runs background sinks after the publish resolves, in registration order", async () => {
    const bus = freshBus();
    const order: string[] = [];
    bus.registerDomainEventSink({
      name: "bg-first",
      mode: "background",
      handle: async () => {
        await new Promise((r) => setTimeout(r, 5));
        order.push("bg-first");
      },
    });
    bus.registerDomainEventSink({
      name: "bg-second",
      mode: "background",
      handle: () => {
        order.push("bg-second");
      },
    });

    await bus.publishDomainEvent(event);
    // The whole point of "background": the publisher is not held up by it.
    expect(order).toEqual([]);

    // Wait for the work itself, not a fixed time: a loaded runner stretches a 5 ms timer.
    await vi.waitFor(() => expect(order).toHaveLength(2));
    expect(order).toEqual(["bg-first", "bg-second"]);
  });

  it("serialises background work across publishes rather than interleaving it", async () => {
    const bus = freshBus();
    const order: string[] = [];
    bus.registerDomainEventSink({
      name: "bg",
      mode: "background",
      handle: async (e) => {
        order.push(`start:${e.entityId}`);
        await new Promise((r) => setTimeout(r, 5));
        order.push(`end:${e.entityId}`);
      },
    });

    await bus.publishDomainEvent({ ...event, entityId: "a" });
    await bus.publishDomainEvent({ ...event, entityId: "b" });
    // Wait for the chain to finish, not a fixed time: a loaded runner stretches a 5 ms timer
    // past 40 ms and the assertion then read a chain still running (battery 4.0.26).
    await vi.waitFor(() => expect(order).toHaveLength(4));

    // One chain, FIFO by publish order: the search indexer's debounce and the
    // workspace sync sink both assume they are never re-entered concurrently.
    expect(order).toEqual(["start:a", "end:a", "start:b", "end:b"]);
  });

  it("keeps the background chain alive after a background sink fails", async () => {
    const bus = freshBus();
    const seen: string[] = [];
    bus.registerDomainEventSink({
      name: "flaky",
      mode: "background",
      handle: (e) => {
        if (e.entityId === "a") {
          throw new Error("background boom");
        }
        seen.push(e.entityId);
      },
    });

    await bus.publishDomainEvent({ ...event, entityId: "a" });
    await bus.publishDomainEvent({ ...event, entityId: "b" });
    await vi.waitFor(() => expect(seen).toEqual(["b"]));

    // A poisoned chain would silently stop every later background delivery --
    // no search reindex, no workspace sync -- with nothing in the log.
    expect(seen).toEqual(["b"]);
  });

  it("delivers to subscribers over a live list, so a self-unsubscribe skips the next one", async () => {
    const bus = freshBus();
    const seen: string[] = [];
    const first = bus.subscribeDomainEvents(() => {
      seen.push("first");
      first();
    });
    bus.subscribeDomainEvents(() => seen.push("second"));
    bus.subscribeDomainEvents(() => seen.push("third"));

    await bus.publishDomainEvent(event);

    // Pinned as it is, not as it should be: the splice shifts the array under
    // the `for...of`, so "second" is skipped. Nothing does this today -- the
    // only subscriber, the workspace watcher, unsubscribes at stop -- and
    // fixing it is a behaviour change that does not belong inside a move.
    expect(seen).toEqual(["first", "third"]);
  });
});
