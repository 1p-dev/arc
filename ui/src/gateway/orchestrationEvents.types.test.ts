/**
 * The poll now sends a `types` filter, which changes the failure mode of this
 * list. It used to be inert documentation — the tail returned every domain
 * event type and each subscriber ignored what it did not want. As a filter, an
 * omission silently starves a consumer: no error, no warning, just a screen
 * that quietly stops updating.
 *
 * These cases pin the two properties that make that impossible by construction:
 * the filter sent on the wire IS the declared set, and the declared set is what
 * the union is derived from, so a handler cannot act on a type the filter omits
 * and still typecheck.
 */
import { describe, expect, it, vi } from "vitest";
import { ORCHESTRATION_EVENT_TYPES, getOrchestrationEventStream } from "./orchestrationEvents";
import type { GatewayClient } from "./client";

function createGateway(onRequest: (method: string, params?: unknown) => unknown): GatewayClient {
  return {
    status: "connected",
    request: vi.fn(async (method: string, params?: unknown) => ({
      ok: true,
      payload: onRequest(method, params),
    })),
    onStatus: vi.fn(() => () => {}),
  } as unknown as GatewayClient;
}

describe("orchestration event type filter", () => {
  it("sends exactly the declared set as the poll filter", async () => {
    const seen: Array<{ method: string; params?: unknown }> = [];
    const gateway = createGateway((method, params) => {
      seen.push({ method, params });
      return method === "orchestration.events.cursor" ? { cursor: 0 } : { events: [], nextCursor: 0 };
    });

    const stream = getOrchestrationEventStream(gateway);
    const unsubscribe = stream.subscribe(() => {});
    // The stream seeds its cursor before the first poll, so allow both to land.
    await vi.waitFor(() => {
      expect(seen.some((call) => call.method === "orchestration.events.since")).toBe(true);
    });
    unsubscribe();

    const since = seen.find((call) => call.method === "orchestration.events.since");
    const types = (since?.params as { types?: string[] } | undefined)?.types;
    expect(types).toBeDefined();
    // Set equality, not length: a swap of one type for another must fail.
    expect(new Set(types)).toEqual(new Set(ORCHESTRATION_EVENT_TYPES));
  });

  it("declares no duplicates", () => {
    expect(new Set(ORCHESTRATION_EVENT_TYPES).size).toBe(ORCHESTRATION_EVENT_TYPES.length);
  });

  it("carries the types the live sidebar acts on", () => {
    // useSidebarSessions.ts:442-446 refetches on these three. If the filter ever
    // drops one, the sidebar stops refreshing with nothing to show for it.
    for (const type of ["session_index.updated", "session_index.read", "session_index.read_scope"]) {
      expect(ORCHESTRATION_EVENT_TYPES).toContain(type);
    }
  });

  it("carries the chat and workspace types other subscribers act on", () => {
    // A representative sample across the other live consumers: chat sync,
    // workspace explorer, flow runs, monitors, projects.
    for (const type of [
      "chat.compaction.start",
      "chat.compaction.end",
      "chat.reply.stuck",
      "chat.reply.stuck.cleared",
      "workspace.files.updated",
      "flow.run.updated",
      "agents.updated",
      "skills.updated",
      "projects.updated",
    ]) {
      expect(ORCHESTRATION_EVENT_TYPES).toContain(type);
    }
  });
});
