import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import { emitRouteEvent } from "../agents/routing/events.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { installGatewayTestHooks, onceMessage, startConnectedServerWithClient } from "./test-helpers.server.js";

installGatewayTestHooks({ scope: "suite" });

let server: Awaited<ReturnType<typeof startConnectedServerWithClient>>["server"];
let ws: WebSocket;

beforeAll(async () => {
  const started = await startConnectedServerWithClient();
  server = started.server;
  ws = started.ws;
});

afterAll(async () => {
  ws.close();
  await server.close();
});

type RoutingEventFrame = {
  type?: string;
  event?: string;
  payload?: { type?: string; sessionId?: string };
};

describe("routing.event on the operator socket", () => {
  // route.resolved fires on every resolution -- several per run, most with
  // no session at all (default-chain lookups with an empty context) -- and no
  // client consumes it: every UI listener skips it as per-message noise. A
  // passthrough loop on one tenant put a dozen of these on the user's socket
  // every few seconds (2026-08-21). Counted at the socket, not the emitter,
  // so a keyless frame cannot slip past.
  test("route.resolved never reaches a client; the table events still do", async () => {
    const seen: RoutingEventFrame[] = [];
    const collector = (data: WebSocket.RawData) => {
      const frame = JSON.parse(textFromUnknown(data)) as RoutingEventFrame;
      if (frame.type === "event" && frame.event === "routing.event") {
        seen.push(frame);
      }
    };
    ws.on("message", collector);
    const tableUpdated = onceMessage<RoutingEventFrame>(
      ws,
      (frame) =>
        frame.type === "event" && frame.event === "routing.event" && frame.payload?.type === "route.table_updated",
    );

    emitRouteEvent({
      type: "route.resolved",
      sessionId: "agent:passthrough:openai:1063f0d5-a80a-48d9-922f-2b481bac65c0",
      ruleId: "generic-passthrough",
      source: "rule",
      primary: "openai-codex/gpt-5.6-terra",
    });
    emitRouteEvent({ type: "route.resolved", source: "default", primary: "openai-codex/gpt-5.6-terra" });
    emitRouteEvent({
      type: "route.resolved",
      sessionId: "agent:main:main",
      source: "default",
      primary: "openai-codex/gpt-5.6-terra",
    });
    // Ordered behind the resolutions on the same socket: once this arrives,
    // anything the server was going to send for them has arrived too.
    emitRouteEvent({ type: "route.table_updated", revision: 7 });

    await tableUpdated;
    ws.off("message", collector);

    expect(seen.map((frame) => frame.payload?.type)).toEqual(["route.table_updated"]);
  });
});
