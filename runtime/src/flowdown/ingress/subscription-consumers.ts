// Generic subscription consumers — the part of the trigger system that
// is NOT flow-specific.
//
// Persistent triggers (channel.message, webhook.fired, etc) can fan out
// to multiple consumer kinds:
//
//   - "flow"     — start a flow run via fireCompiledTrigger (handled by
//                  flowTriggerRuntime; rows in flow_trigger_state)
//   - "callback" — call an in-process function the consumer registered
//                  at boot (rows in subscription_registrations)
//   - "event"    — publish a typed event onto the v4 internal bus so
//                  any number of loose-coupled listeners can react
//                  (rows in subscription_registrations)
//
// This module owns:
//   - The Consumer type (the discriminated union above)
//   - The callback registry (Map<id, handler>)
//   - fireConsumer() — the dispatch switch
//
// The webhook ingress reads matching rows from BOTH tables and calls
// either fireCompiledTrigger (flow) or fireConsumer (non-flow). Same
// pattern when channel-message dispatch is extended later.

import type { EasyPluginApi } from "../../plugins/types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { publishEvent } from "../runtime/event-bus.js";

export type Consumer = { kind: "callback"; id: string } | { kind: "event"; topic: string };

export type ConsumerCallbackArgs = {
  /** What fired this — for logging / diagnostics. e.g. "webhook_received". */
  reason: string;
  /** Trigger envelope: kind + name etc. */
  trigger: { kind: string; [k: string]: unknown };
  /** Payload as published by the inbound source. */
  payload: Record<string, unknown>;
};

export type ConsumerCallback = (args: ConsumerCallbackArgs) => Promise<void> | void;

/**
 * The in-process callback registry, held on a global slot rather than at
 * module scope.
 *
 * This module is evaluated TWICE -- once in the runtime's graph, once in the
 * plugin loader's, which reaches it through `easy/plugin-sdk/easy-flowdown`.
 * The registrar and the firer would sit on opposite sides of that line the
 * moment either one moves: a subsystem calls registerSubscriptionCallback
 * wherever it happens to live, and the webhook ingress fires it.
 *
 * LATENT TODAY, and said plainly so the next reader does not go looking for
 * the live bug: nothing in the tree calls registerSubscriptionCallback outside
 * tests, so the "callback" consumer kind has no production registrar and the
 * map is empty in both graphs. It is on the slot because the failure it would
 * produce is silent -- fireConsumer answers `no callback registered for id`,
 * the ingress logs one per-row outcome nobody watches, and the subscription
 * simply stops arriving -- and because this migration is what will put a
 * registrar on the other side of the line.
 */
const CALLBACKS_KEY = Symbol.for("easy.flowdown.ingress.subscription-callbacks");

function callbackRegistry(): Map<string, ConsumerCallback> {
  return resolveGlobalSingleton(CALLBACKS_KEY, () => new Map<string, ConsumerCallback>());
}

/**
 * Register an in-process callback for the "callback" consumer kind.
 * Returns an unregister fn the caller MUST hold so it can clean up
 * during plugin teardown / hot reload. Replacing an id silently overrides
 * the prior handler (last-writer-wins) — keep ids stable + unique.
 */
export function registerSubscriptionCallback(id: string, fn: ConsumerCallback): () => void {
  if (!id || typeof id !== "string") {
    throw new Error("registerSubscriptionCallback: id is required");
  }
  if (typeof fn !== "function") {
    throw new Error("registerSubscriptionCallback: fn must be a function");
  }
  callbackRegistry().set(id, fn);
  return () => {
    const registry = callbackRegistry();
    if (registry.get(id) === fn) {
      registry.delete(id);
    }
  };
}

/** Visible for tests + diagnostics. */
export function listRegisteredCallbacks(): string[] {
  return Array.from(callbackRegistry().keys());
}

/**
 * Dispatch a single matched subscription to its consumer. Returns a
 * structured result so the ingress can log per-row outcomes.
 */
export async function fireConsumer(
  api: EasyPluginApi | null,
  consumer: Consumer,
  args: ConsumerCallbackArgs,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  switch (consumer.kind) {
    case "callback": {
      const fn = callbackRegistry().get(consumer.id);
      if (!fn) {
        return { ok: false, reason: `no callback registered for id: ${consumer.id}` };
      }
      try {
        await fn(args);
        return { ok: true };
      } catch (err) {
        const msg = (err as Error).message ?? String(err);
        api?.logger?.warn?.(`[subscription consumer:callback ${consumer.id}] threw: ${msg}`);
        return { ok: false, reason: `callback_threw: ${msg}` };
      }
    }
    case "event": {
      try {
        publishEvent({
          type: `topic.${consumer.topic}`,
          source: `subscription:${args.trigger.kind}`,
          payload: { trigger: args.trigger, ...args.payload },
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: `publish_failed: ${(err as Error).message}` };
      }
    }
    default: {
      const k = (consumer as { kind: string }).kind;
      return { ok: false, reason: `unknown_consumer_kind: ${k}` };
    }
  }
}

/**
 * Compute the indexable consumerKey from a Consumer. Stored in the
 * subscription_registrations row alongside the JSON for fast lookup.
 */
export function consumerKey(consumer: Consumer): string {
  switch (consumer.kind) {
    case "callback":
      return `callback:${consumer.id}`;
    case "event":
      return `event:${consumer.topic}`;
  }
}

/** Parse the JSON `consumer` column on a row. Throws on malformed JSON. */
export function parseConsumer(json: string): Consumer {
  const parsed = JSON.parse(json) as { kind?: string; id?: string; topic?: string };
  if (parsed.kind === "callback" && typeof parsed.id === "string") {
    return { kind: "callback", id: parsed.id };
  }
  if (parsed.kind === "event" && typeof parsed.topic === "string") {
    return { kind: "event", topic: parsed.topic };
  }
  throw new Error(`invalid consumer JSON: ${json}`);
}

/** Remove all callback registrations whose id starts with the given prefix.
 *  Useful when a subsystem reloads. */
export function unregisterCallbacksWithPrefix(prefix: string): number {
  let removed = 0;
  const registry = callbackRegistry();
  // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: the loop deletes from the registry it is walking.
  for (const id of [...registry.keys()]) {
    if (id.startsWith(prefix)) {
      registry.delete(id);
      removed += 1;
    }
  }
  return removed;
}

// Test-only: clear the registry entirely (vitest beforeEach uses this).
export const __testing = {
  clear: () => callbackRegistry().clear(),
  size: () => callbackRegistry().size,
};
