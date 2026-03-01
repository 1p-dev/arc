/**
 * Trace collector -- subscribes to gateway agent events and builds
 * structured trace trees from lifecycle + tool call events.
 */

import type { GatewayTestClient } from "./gateway-client.js";
import type { AgentEvent, Trace, TraceEvent, TraceEventType, Unsubscribe } from "./types.js";

function classifyEvent(event: AgentEvent): TraceEventType {
  const e = event.event ?? "";
  if (e === "lifecycle:start" || e === "lifecycle") {
    const stage = (event.payload as Record<string, unknown>)?.stage;
    if (stage === "start") return "lifecycle:start";
    if (stage === "end") return "lifecycle:end";
    return e === "lifecycle:start" ? "lifecycle:start" : "lifecycle:end";
  }
  if (e === "lifecycle:end") return "lifecycle:end";
  if (e === "tool_call" || e === "tool_use") return "tool_call";
  if (e === "tool_result") return "tool_result";
  if (e === "text" || e === "content_block_delta" || e === "text_delta") return "text";
  if (e === "spawn" || e === "session_spawn") return "spawn";
  return "unknown";
}

function createEmptyTrace(sessionKey: string): Trace {
  return {
    sessionKey,
    events: [],
    children: [],
    duration: 0,
    toolCalls: [],
    completed: false,
  };
}

export class TraceCollector {
  private client: GatewayTestClient;
  private traces = new Map<string, Trace>();
  private rootSessionKey: string | null = null;
  private unsubscribe: Unsubscribe | null = null;
  private completionResolve: ((trace: Trace) => void) | null = null;
  private completionReject: ((err: Error) => void) | null = null;
  private startTime = 0;

  constructor(client: GatewayTestClient) {
    this.client = client;
  }

  /**
   * Start collecting events for a session key (and any children it spawns).
   */
  collect(sessionKey: string): void {
    this.rootSessionKey = sessionKey;
    this.startTime = Date.now();
    this.traces.set(sessionKey, createEmptyTrace(sessionKey));

    // Subscribe to all events, filter in the handler
    this.unsubscribe = this.client.onEvent({}, (event) => {
      this.handleEvent(event);
    });
  }

  private handleEvent(event: AgentEvent): void {
    const sk = event.sessionKey;
    if (!sk) return;

    // Only collect events for our root session or known children
    if (sk !== this.rootSessionKey && !this.traces.has(sk)) {
      // Check if this might be a child we should track
      // (spawned sessions will be registered via spawn events)
      return;
    }

    const traceEvent: TraceEvent = {
      timestamp: Date.now(),
      sessionKey: sk,
      runId: (event.runId as string) ?? "",
      type: classifyEvent(event),
      raw: event,
    };

    // Extract tool call details
    if (traceEvent.type === "tool_call") {
      const p = event.payload as Record<string, unknown> | undefined;
      traceEvent.toolName = (p?.name ?? p?.tool_name ?? p?.toolName) as string | undefined;
      traceEvent.toolArgs = (p?.input ?? p?.args ?? p?.arguments) as Record<string, unknown> | undefined;
    }

    // Extract tool result details
    if (traceEvent.type === "tool_result") {
      const p = event.payload as Record<string, unknown> | undefined;
      traceEvent.toolName = (p?.name ?? p?.tool_name ?? p?.toolName) as string | undefined;
      traceEvent.toolResult = p?.output ?? p?.result ?? p?.content;
    }

    // Handle spawn events -- register child traces
    if (traceEvent.type === "spawn") {
      const p = event.payload as Record<string, unknown> | undefined;
      const childKey = (p?.sessionKey ?? p?.childSessionKey ?? p?.session_key) as string | undefined;
      if (childKey && !this.traces.has(childKey)) {
        const childTrace = createEmptyTrace(childKey);
        this.traces.set(childKey, childTrace);
        traceEvent.spawnedSessionKey = childKey;

        // Add child to parent
        const parentTrace = this.traces.get(sk);
        if (parentTrace) {
          parentTrace.children.push(childTrace);
        }
      }
    }

    // Add event to the appropriate trace
    let trace = this.traces.get(sk);
    if (!trace) {
      trace = createEmptyTrace(sk);
      this.traces.set(sk, trace);
    }
    trace.events.push(traceEvent);

    // Track tool calls in order
    if (traceEvent.type === "tool_call" && traceEvent.toolName) {
      trace.toolCalls.push(traceEvent.toolName);
    }

    // Check for completion of root session
    if (traceEvent.type === "lifecycle:end" && sk === this.rootSessionKey) {
      trace.completed = true;
      trace.duration = Date.now() - this.startTime;
      if (this.completionResolve) {
        this.completionResolve(trace);
        this.completionResolve = null;
        this.completionReject = null;
      }
    }
  }

  /**
   * Wait for the root session to complete (lifecycle:end), with timeout.
   * Must call collect() first.
   */
  waitForCompletion(timeoutMs = 120_000): Promise<Trace> {
    if (!this.rootSessionKey) {
      return Promise.reject(new Error("No session being collected -- call collect() first"));
    }

    const trace = this.traces.get(this.rootSessionKey);
    if (trace?.completed) {
      return Promise.resolve(trace);
    }

    return new Promise<Trace>((resolve, reject) => {
      this.completionResolve = resolve;
      this.completionReject = reject;

      setTimeout(() => {
        if (this.completionReject) {
          const t = this.traces.get(this.rootSessionKey!);
          this.completionReject(
            new Error(
              `Trace collection timed out after ${timeoutMs}ms. ` +
                `Collected ${t?.events.length ?? 0} events, ` +
                `tool calls: [${t?.toolCalls.join(", ") ?? ""}]`,
            ),
          );
          this.completionResolve = null;
          this.completionReject = null;
        }
      }, timeoutMs);
    });
  }

  /** Get the current trace for the root session (even if incomplete). */
  getTrace(): Trace | null {
    if (!this.rootSessionKey) return null;
    return this.traces.get(this.rootSessionKey) ?? null;
  }

  /** Stop collecting events. */
  stop(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.completionResolve = null;
    this.completionReject = null;
  }
}
