import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DomainEvent } from "../../plugin/src/events/types.js";

// The bus keeps its sink and subscriber lists at module scope with no reset, so
// each test needs a fresh module instance.
async function freshBus() {
  vi.resetModules();
  return import("../../plugin/src/events/bus.js");
}

const event = { type: "workspace.updated", entityId: "ws-a", workspaceId: "ws-a" } as unknown as DomainEvent;

describe("publishDomainEvent subscriber delivery", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("notifies subscribers when no background sink is registered", async () => {
    const bus = await freshBus();
    const seen: DomainEvent[] = [];
    bus.subscribeDomainEvents((e) => seen.push(e));

    await bus.publishDomainEvent(event);

    // Delivery used to be gated on a background sink existing, which coupled
    // the workspace watcher's registration path to an unrelated subsystem.
    expect(seen).toHaveLength(1);
    expect(seen[0]?.entityId).toBe("ws-a");
  });

  it("notifies subscribers alongside inline and background sinks", async () => {
    const bus = await freshBus();
    const order: string[] = [];
    bus.registerDomainEventSink({ name: "inline", handle: async () => { order.push("inline"); } });
    bus.registerDomainEventSink({ name: "bg", mode: "background", handle: async () => { order.push("bg"); } });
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
    const bus = await freshBus();
    const seen: string[] = [];
    bus.subscribeDomainEvents(() => {
      throw new Error("subscriber blew up");
    });
    bus.subscribeDomainEvents(() => seen.push("second"));

    await expect(bus.publishDomainEvent(event)).resolves.toBeUndefined();
    expect(seen).toEqual(["second"]);
  });

  it("stops delivering after unsubscribe", async () => {
    const bus = await freshBus();
    const seen: string[] = [];
    const unsubscribe = bus.subscribeDomainEvents(() => seen.push("hit"));

    await bus.publishDomainEvent(event);
    unsubscribe();
    await bus.publishDomainEvent(event);

    expect(seen).toEqual(["hit"]);
  });
});
