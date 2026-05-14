// Event publisher for the v4 bus.
//
// Internal providers (mediator, agent-runner, sub-flow-runner, timer
// scheduler, webhook receiver) call publishEvent() to push typed events
// onto the bus. The dispatcher (dispatcher.ts) listens, matches against
// open flow_run_waits + flow_trigger_state subscriptions, and routes.
//
// We use an in-process Node.js EventEmitter for v4 internal events.
// Earlier versions tried `api.emit("runtime_v4.event", ...)` but the
// OpenClaw plugin SDK does NOT expose an `emit` primitive — only
// `api.on(...)` for hook subscriptions. So publishes silently failed,
// and the dispatcher never woke on ask.completed / timer.fired /
// ask.timeout events. The shared EventEmitter (`getInternalBus()`)
// is process-local and safe because every v4 module runs in the
// same plugin process.
//
// External providers (channel plugins, webhook receivers, pollers)
// still emit via OpenClaw hooks (api.on("message_received", ...)
// etc.); the dispatcher listens to both surfaces uniformly.

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { FlowEvent } from "./types.js";

let _api: OpenClawPluginApi | null = null;

/**
 * Shared in-process bus for v4 internal events. Stashed on globalThis
 * so plugin double-evaluation (OpenClaw evaluates the plugin entry
 * multiple times during boot — see engram/concepts/problems/openclaw-
 * plugin-double-evaluation.md) doesn't end up with two competing
 * EventEmitter instances where the dispatcher subscribes to one and
 * publishEvent emits on the other.
 */
const BUS_KEY = "__runtimeV4InternalBus";
export function getInternalBus(): EventEmitter {
  const g = globalThis as { [k: string]: unknown };
  let bus = g[BUS_KEY] as EventEmitter | undefined;
  if (!bus) {
    bus = new EventEmitter();
    bus.setMaxListeners(50);
    g[BUS_KEY] = bus;
  }
  return bus;
}

export function bindEventBus(api: OpenClawPluginApi): void {
  _api = api;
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
    _api?.logger?.warn?.(`[runtime-v4 eventBus] publish failed: ${(err as Error).message}`);
  }
  return event;
}
