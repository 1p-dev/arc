// Event publisher for the v4 bus.
//
// Internal providers (mediator, agent-runner, sub-flow-runner, timer
// scheduler, webhook receiver) call publishEvent() to push typed events
// onto the bus. The dispatcher (dispatcher.ts) listens, matches against
// open flow_run_waits + flow_trigger_state subscriptions, and routes.
//
// External providers (channel plugins, webhook receivers, pollers) emit
// via the existing flow.events.emit / OpenClaw hooks; the dispatcher
// listens to both surfaces uniformly via api.on(...).

import { randomUUID } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { FlowEvent } from "./types.js";

let _api: OpenClawPluginApi | null = null;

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
  // Emit on the OpenClaw event bus. The v4 dispatcher subscribes via
  // api.on("runtime_v4.event", ...).
  if (_api) {
    try {
      // Use the api.emit primitive if available, otherwise hook-runner.
      // OpenClaw exposes emit via api.emitEvent / api.events.emit depending
      // on the SDK surface; we use the hook bus for portability.
      (_api as any).emit?.("runtime_v4.event", { event });
    } catch {
      // Best-effort; if the bus isn't wired the dispatcher won't see it.
    }
  }
  return event;
}
