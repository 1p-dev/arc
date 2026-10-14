import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import {
  publishDomainEvent,
  registerDomainEventSink,
  resetDomainEventBusForTests,
  subscribeDomainEvents,
} from "./bus.js";
import type { DomainEvent } from "./types.js";

/**
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles
 * it with its own jiti instance, so outside a dist runtime the bus module is
 * evaluated a second time in a registry of its own. The bus exists to be ONE
 * bus per process: the sinks are registered once at boot from the plugin's
 * `events/init.ts`, and every publisher call in the product must reach them.
 * Two buses would not fail loudly -- the publish would resolve, the sinks would
 * simply never run -- so the guarantee is asserted here rather than assumed.
 *
 * This holds both graphs at once and proves they meet: a sink registered in one
 * receives an event published from the other, in both directions.
 */

type PluginSdkDomainEvents = typeof import("../../infra/domain-events/bus.js");

const event = {
  type: "workspace.updated",
  scopeKey: "workspace:ws-1",
  entityType: "workspace",
  entityId: "ws-1",
  createdAt: "2026-08-29T00:00:00.000Z",
} as DomainEvent;

describe("domain event bus across plugin loader module graphs", () => {
  let pluginGraph: PluginSdkDomainEvents;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of the bus in its graph.
    expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/config-runtime\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    pluginGraph = (await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "infra", "domain-events", "bus.ts"),
    )) as PluginSdkDomainEvents;
  });

  afterEach(() => {
    resetDomainEventBusForTests();
  });

  it("loads a genuinely separate copy of the bus module", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make every convergence check trivially true.
    expect(pluginGraph.publishDomainEvent).not.toBe(publishDomainEvent);
    expect(pluginGraph.registerDomainEventSink).not.toBe(registerDomainEventSink);
  });

  it("delivers to a core sink an event published from the plugin graph", async () => {
    resetDomainEventBusForTests();
    const seen: DomainEvent[] = [];
    registerDomainEventSink({
      name: "core-sink",
      handle: (e) => {
        seen.push(e);
      },
    });

    await pluginGraph.publishDomainEvent(event);

    // This is the boot arrangement: the sinks are registered from one side and
    // the publishers fire from the other.
    expect(seen.map((e) => e.entityId)).toEqual(["ws-1"]);
  });

  it("delivers to a plugin-graph sink an event published from core", async () => {
    resetDomainEventBusForTests();
    const seen: DomainEvent[] = [];
    pluginGraph.registerDomainEventSink({
      name: "plugin-sink",
      handle: (e) => {
        seen.push(e);
      },
    });

    await publishDomainEvent(event);

    expect(seen.map((e) => e.entityId)).toEqual(["ws-1"]);
  });

  it("shares subscribers and their unsubscribe across the two graphs", async () => {
    resetDomainEventBusForTests();
    const seen: string[] = [];
    const unsubscribe = pluginGraph.subscribeDomainEvents(() => seen.push("plugin"));
    subscribeDomainEvents(() => seen.push("core"));

    await publishDomainEvent(event);
    unsubscribe();
    await pluginGraph.publishDomainEvent(event);

    expect(seen).toEqual(["plugin", "core", "core"]);
  });

  it("lets a reset from core empty the bus the plugin graph sees", async () => {
    resetDomainEventBusForTests();
    const seen: string[] = [];
    pluginGraph.registerDomainEventSink({
      name: "plugin-sink",
      handle: () => {
        seen.push("hit");
      },
    });

    resetDomainEventBusForTests();
    await pluginGraph.publishDomainEvent(event);

    // One slot, one lifecycle: the per-test reset must not leave a sink alive
    // in the other graph.
    expect(seen).toEqual([]);
  });
});
