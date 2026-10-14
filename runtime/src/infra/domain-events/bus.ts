/**
 * The in-process domain event bus: one publish call, N sinks, N subscribers.
 *
 * ONE bus per process, kept on `globalThis` through `resolveGlobalSingleton`
 * and a `Symbol.for` key rather than in module `let`s. While the bus lived
 * inside the plugin, module scope was enough: every importer was in the
 * plugin's own graph. Reached through a plugin-sdk seam it is not, because the
 * plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime every core module the
 * SDK re-exports is evaluated a second time in a registry of its own
 * (dev-skills/router-coding, 2026-08-16). Module scope would then be one bus
 * PER GRAPH: the sinks registered at boot -- the sqlite store, the workspace
 * sync sink, the search indexer -- would sit on one of them, and every
 * publisher call from the other would reach nobody, silently. No error, no
 * warning: the UI would just stop refreshing and the search index would stop
 * following writes.
 *
 * Sinks are the durable and infrastructural consumers, registered once at boot
 * and never removed. Subscribers are in-process listeners that come and go
 * (the workspace watcher's registration path is one), so they get an
 * unsubscribe.
 */

import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { DomainEvent, DomainEventSink } from "./types.js";

type DomainEventSubscriber = (event: DomainEvent) => void;

/**
 * The half of a logger this module uses. Structural on purpose: the bus is on
 * the write path of every mutation in the product, and a nominal import of the
 * plugin logger type would put the plugin type surface in the graph of every
 * module that publishes an event. `PluginLogger` satisfies it.
 */
export type DomainEventBusLogger = { warn?: (message: string) => void };

type DomainEventBusState = {
  logger: DomainEventBusLogger | undefined;
  sinks: DomainEventSink[];
  subscribers: DomainEventSubscriber[];
  backgroundChain: Promise<void>;
};

const STATE_KEY = Symbol.for("player-one.domain-events.bus.state");
const state = resolveGlobalSingleton<DomainEventBusState>(STATE_KEY, () => ({
  logger: undefined,
  sinks: [],
  subscribers: [],
  backgroundChain: Promise.resolve(),
}));

export function initializeDomainEventBus(nextLogger?: DomainEventBusLogger): void {
  state.logger = nextLogger;
}

export function registerDomainEventSink(sink: DomainEventSink): void {
  state.sinks.push(sink);
}

export function subscribeDomainEvents(callback: DomainEventSubscriber): () => void {
  state.subscribers.push(callback);
  return () => {
    const index = state.subscribers.indexOf(callback);
    if (index >= 0) {
      state.subscribers.splice(index, 1);
    }
  };
}

export async function publishDomainEvent(event: DomainEvent): Promise<void> {
  for (const sink of state.sinks) {
    if ((sink.mode ?? "inline") !== "inline") {
      continue;
    }
    await invokeSink(sink, event);
  }

  // Subscribers are notified for every published event. This used to sit below
  // the background-sink early return, which silently made subscriber delivery
  // depend on some unrelated sink being registered -- and the workspace
  // watcher's registration path is a subscriber, so removing the last
  // background sink would have stopped new workspaces being watched at all.
  for (const subscriber of state.subscribers) {
    try {
      subscriber(event);
    } catch {
      // subscribers are fire-and-forget
    }
  }

  const backgroundSinks = state.sinks.filter((sink) => (sink.mode ?? "inline") === "background");
  if (backgroundSinks.length === 0) {
    return;
  }

  state.backgroundChain = state.backgroundChain
    .catch(() => undefined)
    .then(async () => {
      for (const sink of backgroundSinks) {
        await invokeSink(sink, event);
      }
    });
}

async function invokeSink(sink: DomainEventSink, event: DomainEvent): Promise<void> {
  try {
    await sink.handle(event);
  } catch (error) {
    state.logger?.warn?.(
      `[events] sink ${sink.name} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Test-only: empty the bus. Production never calls it.
 *
 * The state is shared through `globalThis` and therefore survives
 * `vi.resetModules()`, which is how each case used to get a fresh bus while
 * the module lived in the plugin. Call this in `beforeEach` instead: a leaked
 * sink from an earlier case would otherwise receive every later case's events.
 */
export function resetDomainEventBusForTests(): void {
  state.logger = undefined;
  state.sinks.length = 0;
  state.subscribers.length = 0;
  state.backgroundChain = Promise.resolve();
}
