/**
 * Trace collector -- subscribes to runtime agent events and builds
 * structured trace trees from lifecycle + tool call events.
 *
 * Runtime event format (stream-based):
 *   { stream: "lifecycle", data: { phase: "start"|"end" }, sessionKey, runId, seq, ts }
 *   { stream: "assistant", data: { text, delta }, sessionKey, runId, seq, ts }
 *   { stream: "tool",      data: { phase: "start"|"result", name, ... }, sessionKey, runId, seq, ts }
 *   { event: "chat",       state: "delta"|"final", message: { role, content }, sessionKey, runId, seq }
 */

import type { GatewayTestClient } from "./gateway-client.js";
import type { AgentEvent, Trace, TraceEvent, TraceEventType, Unsubscribe } from "./types.js";

function classifyEvent(event: AgentEvent): TraceEventType {
  // Runtime events use two conventions:
  //   1. stream-based: { stream: "lifecycle"|"assistant"|"tool", data: { phase, ... } }
  //   2. event-based:  { event: "chat"|"lifecycle:start"|"tool_call"|... }
  const stream = (event as Record<string, unknown>).stream as string | undefined;
  const data = (event as Record<string, unknown>).data as Record<string, unknown> | undefined;
  const e = event.event ?? "";

  // Stream-based format (primary runtime format)
  if (stream === "lifecycle") {
    const phase = data?.phase as string | undefined;
    if (phase === "start") return "lifecycle:start";
    if (phase === "end" || phase === "error") return "lifecycle:end";
    return "lifecycle:start"; // fallback
  }
  if (stream === "tool") {
    const phase = data?.phase as string | undefined;
    if (phase === "start") return "tool_call";
    if (phase === "result" || phase === "end") return "tool_result";
    if (phase === "update") return "tool_call"; // partial update
    return "tool_call";
  }
  if (stream === "assistant") return "text";
  if (stream === "spawn") return "spawn";

  // Event-based format (legacy/alternative)
  if (e === "lifecycle:start") return "lifecycle:start";
  if (e === "lifecycle:end") return "lifecycle:end";
  if (e === "lifecycle") {
    const stage = (event.payload as Record<string, unknown>)?.stage;
    if (stage === "start") return "lifecycle:start";
    if (stage === "end") return "lifecycle:end";
    return "lifecycle:end";
  }
  if (e === "tool_call" || e === "tool_use") return "tool_call";
  if (e === "tool_result") return "tool_result";
  if (e === "text" || e === "content_block_delta" || e === "text_delta") return "text";
  if (e === "spawn" || e === "session_spawn") return "spawn";
  if (e === "chat") return "text"; // chat delta/final events
  return "unknown";
}

/** Extract tool name from an event, handling both stream and event formats. */
function extractToolName(event: AgentEvent): string | undefined {
  const data = (event as Record<string, unknown>).data as Record<string, unknown> | undefined;
  if (data?.name) return data.name as string;
  if (data?.toolName) return data.toolName as string;
  if (data?.tool_name) return data.tool_name as string;
  // Legacy payload format
  const p = event.payload as Record<string, unknown> | undefined;
  return (p?.name ?? p?.tool_name ?? p?.toolName) as string | undefined;
}

/** Extract tool args from an event. */
function extractToolArgs(event: AgentEvent): Record<string, unknown> | undefined {
  const data = (event as Record<string, unknown>).data as Record<string, unknown> | undefined;
  if (data?.input) return data.input as Record<string, unknown>;
  if (data?.args) return data.args as Record<string, unknown>;
  if (data?.arguments) return data.arguments as Record<string, unknown>;
  const p = event.payload as Record<string, unknown> | undefined;
  return (p?.input ?? p?.args ?? p?.arguments) as Record<string, unknown> | undefined;
}

/** Extract tool result from an event. */
function extractToolResult(event: AgentEvent): unknown {
  const data = (event as Record<string, unknown>).data as Record<string, unknown> | undefined;
  if (data) return data.result ?? data.output ?? data.content;
  const p = event.payload as Record<string, unknown> | undefined;
  return p?.output ?? p?.result ?? p?.content;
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
  private completionTimer: ReturnType<typeof setTimeout> | null = null;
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
      traceEvent.toolName = extractToolName(event);
      traceEvent.toolArgs = extractToolArgs(event);
    }

    // Extract tool result details
    if (traceEvent.type === "tool_result") {
      traceEvent.toolName = extractToolName(event);
      traceEvent.toolResult = extractToolResult(event);
    }

    // Handle spawn events -- register child traces
    if (traceEvent.type === "spawn") {
      const data = (event as Record<string, unknown>).data as Record<string, unknown> | undefined;
      const p = event.payload as Record<string, unknown> | undefined;
      const childKey = (data?.sessionKey ?? data?.childSessionKey ?? p?.sessionKey ?? p?.childSessionKey ?? p?.session_key) as string | undefined;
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
        const resolve = this.completionResolve;
        this.completionResolve = null;
        this.completionReject = null;
        if (this.completionTimer) {
          clearTimeout(this.completionTimer);
          this.completionTimer = null;
        }
        resolve(trace);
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

      this.completionTimer = setTimeout(() => {
        this.completionTimer = null;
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
    if (this.completionTimer) {
      clearTimeout(this.completionTimer);
      this.completionTimer = null;
    }
  }
}
