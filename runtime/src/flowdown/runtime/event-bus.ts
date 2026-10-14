// Event publisher for the v4 bus.
//
// Internal providers (mediator, agent-runner, sub-flow-runner, timer
// scheduler, webhook receiver) call publishEvent() to push typed events
// onto the bus. The dispatcher (dispatcher.ts) listens, matches against
// open flow_run_waits + flow_trigger_state subscriptions, and routes.
//
// We use an in-process Node.js EventEmitter for v4 internal events.
// Earlier versions tried `api.emit("runtime_v4.event", ...)` but the
// Player One plugin SDK does NOT expose an `emit` primitive — only
// `api.on(...)` for hook subscriptions. So publishes silently failed,
// and the dispatcher never woke on ask.completed / timer.fired /
// ask.timeout events. The shared EventEmitter (`getInternalBus()`)
// is process-local and safe because every v4 module runs in the
// same process: the runtime and the plugin loader are two module
// graphs inside one process, and the emitter is held on a global
// slot so both of them resolve the same one.
//
// External providers (channel plugins, webhook receivers, pollers)
// still emit via Player One hooks (api.on("message_received", ...)
// etc.); the dispatcher listens to both surfaces uniformly.

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { FlowEvent } from "./types.js";

/**
 * Shared in-process state for the v4 internal bus: the emitter, and the api
 * whose logger reports a failed publish.
 *
 * Held on a global slot rather than at module scope because this module is
 * evaluated TWICE -- once in the runtime's graph, once in the plugin loader's,
 * which reaches it through `player-one/plugin-sdk/player-one-flowdown`. Two emitters means
 * the dispatcher subscribes to one while publishEvent emits on the other, so a
 * suspended run waits forever with nothing in the log; two api slots means the
 * publish failure is warned into the graph nobody is reading.
 *
 * The emitter was already stashed on globalThis under a string key for the
 * same reason one level down: Player One evaluates the plugin entry more than
 * once during boot (engram/concepts/problems/player-one-plugin-double-
 * evaluation.md). The symbol key is that trick, collision-proof, and it now
 * carries the bound api with the emitter instead of leaving it at module scope
 * where the two graphs would each keep their own.
 */
type InternalBusState = { bus: EventEmitter; api: PlayerOnePluginApi | null };

const INTERNAL_BUS_KEY = Symbol.for("player-one.flowdown.runtime.internal-bus");

function busState(): InternalBusState {
  return resolveGlobalSingleton<InternalBusState>(INTERNAL_BUS_KEY, () => {
    const bus = new EventEmitter();
    bus.setMaxListeners(50);
    return { bus, api: null };
  });
}

export function getInternalBus(): EventEmitter {
  return busState().bus;
}

export function bindEventBus(api: PlayerOnePluginApi): void {
  busState().api = api;
}

/**
 * Publish an internal event onto the bus. The dispatcher's listener
 * picks it up on the next tick and resolves any matching awaits.
 *
 * Internal-source events follow these conventions:
 *   - type: dotted ("ask.completed", "ask.timeout", "timer.fired", ...)
 *   - source: "internal:<provider>" or "run:<runId>" for flow.event
 *   - correlationId: set for reply-style events; absent for emit-style
 */
export function publishEvent(input: {
  type: string;
  source: string;
  payload: Record<string, unknown>;
  correlationId?: string;
}): FlowEvent {
  const event: FlowEvent = {
    id: `evt_${randomUUID().replace(/-/g, "")}`,
    type: input.type,
    source: input.source,
    correlationId: input.correlationId,
    payload: input.payload,
    when: new Date().toISOString(),
  };
  try {
    getInternalBus().emit("runtime_v4.event", { event });
  } catch (err) {
    busState().api?.logger?.warn?.(`[runtime eventBus] publish failed: ${(err as Error).message}`);
  }
  return event;
}
