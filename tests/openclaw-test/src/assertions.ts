/**
 * Trajectory assertion helpers for agent traces.
 *
 * These throw on failure (designed for use with any test runner).
 */

import type { Trace, TraceEvent } from "./types.js";

function getToolCalls(trace: Trace): TraceEvent[] {
  return trace.events.filter((e) => e.type === "tool_call");
}

/** Assert that a tool was called at least once. */
export function expectToolCalled(trace: Trace, toolName: string): void {
  if (!trace.toolCalls.includes(toolName)) {
    throw new Error(
      `Expected tool "${toolName}" to be called.\n` +
        `Actual tool calls: [${trace.toolCalls.join(", ")}]`,
    );
  }
}

/** Assert that a tool was never called. */
export function expectToolNotCalled(trace: Trace, toolName: string): void {
  if (trace.toolCalls.includes(toolName)) {
    throw new Error(
      `Expected tool "${toolName}" NOT to be called, but it was.\n` +
        `Tool calls: [${trace.toolCalls.join(", ")}]`,
    );
  }
}

/** Assert that tool A was called before tool B. */
export function expectToolCalledBefore(trace: Trace, first: string, second: string): void {
  const firstIdx = trace.toolCalls.indexOf(first);
  const secondIdx = trace.toolCalls.indexOf(second);
  if (firstIdx < 0) {
    throw new Error(`Expected "${first}" to be called before "${second}", but "${first}" was never called.`);
  }
  if (secondIdx < 0) {
    throw new Error(`Expected "${first}" to be called before "${second}", but "${second}" was never called.`);
  }
  if (firstIdx >= secondIdx) {
    throw new Error(
      `Expected "${first}" (index ${firstIdx}) to be called before "${second}" (index ${secondIdx}).`,
    );
  }
}

/** Assert that a tool was called with specific args (shallow match). */
export function expectToolCalledWithArgs(
  trace: Trace,
  toolName: string,
  argsMatcher: Record<string, unknown>,
): void {
  const calls = getToolCalls(trace).filter((e) => e.toolName === toolName);
  if (calls.length === 0) {
    throw new Error(`Expected tool "${toolName}" to be called, but it was never called.`);
  }
  const match = calls.some((call) => {
    if (!call.toolArgs) return false;
    return Object.entries(argsMatcher).every(([key, value]) => {
      const actual = call.toolArgs![key];
      if (typeof value === "string" && typeof actual === "string") {
        return actual.includes(value);
      }
      return actual === value;
    });
  });
  if (!match) {
    throw new Error(
      `Expected tool "${toolName}" to be called with args matching ${JSON.stringify(argsMatcher)}.\n` +
        `Actual calls: ${JSON.stringify(calls.map((c) => c.toolArgs), null, 2)}`,
    );
  }
}

/** Assert exact tool call count. */
export function expectToolCallCount(trace: Trace, toolName: string, count: number): void {
  const actual = trace.toolCalls.filter((t) => t === toolName).length;
  if (actual !== count) {
    throw new Error(`Expected "${toolName}" to be called ${count} time(s), but was called ${actual} time(s).`);
  }
}

/** Assert minimum tool call count. */
export function expectToolCallCountAtLeast(trace: Trace, toolName: string, min: number): void {
  const actual = trace.toolCalls.filter((t) => t === toolName).length;
  if (actual < min) {
    throw new Error(
      `Expected "${toolName}" to be called at least ${min} time(s), but was called ${actual} time(s).`,
    );
  }
}

/** Assert that none of the listed tools were called. */
export function expectNoForbiddenTools(trace: Trace, forbidden: string[]): void {
  const violations = trace.toolCalls.filter((t) => forbidden.includes(t));
  if (violations.length > 0) {
    throw new Error(
      `Forbidden tool(s) were called: [${[...new Set(violations)].join(", ")}]\n` +
        `Full tool call sequence: [${trace.toolCalls.join(", ")}]`,
    );
  }
}

/** Assert that the trace spawned a child matching the given criteria. */
export function expectSpawnedChild(
  trace: Trace,
  matcher: { sessionKey?: string; agentId?: string },
): void {
  const spawns = trace.events.filter((e) => e.type === "spawn");
  if (spawns.length === 0) {
    throw new Error("Expected at least one child spawn, but none occurred.");
  }
  if (matcher.sessionKey) {
    const found = spawns.some((e) => e.spawnedSessionKey === matcher.sessionKey);
    if (!found) {
      throw new Error(
        `Expected spawn with sessionKey "${matcher.sessionKey}".\n` +
          `Spawned sessions: [${spawns.map((e) => e.spawnedSessionKey).join(", ")}]`,
      );
    }
  }
  if (matcher.agentId) {
    const found = trace.children.some((child) =>
      child.events.some((e) => e.agentId === matcher.agentId),
    );
    if (!found) {
      throw new Error(`Expected spawned child with agentId "${matcher.agentId}", but none found.`);
    }
  }
}

/** Assert that a child trace completed. */
export function expectChildCompleted(trace: Trace, childSessionKey: string): void {
  const child = trace.children.find((c) => c.sessionKey === childSessionKey);
  if (!child) {
    throw new Error(
      `Expected child trace "${childSessionKey}" but no such child found.\n` +
        `Children: [${trace.children.map((c) => c.sessionKey).join(", ")}]`,
    );
  }
  if (!child.completed) {
    throw new Error(
      `Expected child trace "${childSessionKey}" to be completed, but it is not.\n` +
        `Events: ${child.events.length}, tool calls: [${child.toolCalls.join(", ")}]`,
    );
  }
}

/** Assert that the trace completed (lifecycle:end received). */
export function expectTraceCompleted(trace: Trace): void {
  if (!trace.completed) {
    throw new Error(
      `Expected trace to be completed, but lifecycle:end was not received.\n` +
        `Events: ${trace.events.length}, tool calls: [${trace.toolCalls.join(", ")}]`,
    );
  }
}

/** Assert that a tool result contains a substring. */
export function expectToolResultContains(trace: Trace, toolName: string, substring: string): void {
  const results = trace.events.filter((e) => e.type === "tool_result" && e.toolName === toolName);
  if (results.length === 0) {
    throw new Error(`No tool results found for "${toolName}".`);
  }
  const found = results.some((r) => {
    const text = typeof r.toolResult === "string" ? r.toolResult : JSON.stringify(r.toolResult);
    return text.includes(substring);
  });
  if (!found) {
    throw new Error(
      `Expected a tool result for "${toolName}" containing "${substring}", but none matched.`,
    );
  }
}
