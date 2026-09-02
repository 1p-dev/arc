import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  connectOk,
  getFreePort,
  installGatewayTestHooks,
  onceMessage,
  startGatewayServer,
  trackConnectChallengeNonce,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

let server: Awaited<ReturnType<typeof startGatewayServer>>;
let port = 0;

beforeAll(async () => {
  port = await getFreePort();
  server = await startGatewayServer(port, { controlUiEnabled: true });
});

afterAll(async () => {
  await server.close();
});

const openClient = async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  trackConnectChallengeNonce(ws);
  await new Promise<void>((resolve) => ws.once("open", resolve));
  await connectOk(ws);
  return ws;
};

// [g1-patch] config.apply requires `acknowledged_skills_loaded: true`. These
// tests are checking validation paths *other* than the gate, so they pass the
// flag to get past it. The refusal behavior is covered in
// server.config-patch.test.ts.
const sendConfigApply = async (ws: WebSocket, id: string, raw: unknown) => {
  ws.send(
    JSON.stringify({
      type: "req",
      id,
      method: "config.apply",
      params: { raw, acknowledged_skills_loaded: true },
    }),
  );
  return onceMessage<{ ok: boolean; error?: { message?: string } }>(ws, (o) => {
    const msg = o as { type?: string; id?: string };
    return msg.type === "res" && msg.id === id;
  });
};

describe("gateway config.apply", () => {
  it("rejects invalid raw config", async () => {
    const ws = await openClient();
    try {
      const id = "req-1";
      const res = await sendConfigApply(ws, id, "{");
      expect(res.ok).toBe(false);
      expect(res.error?.message ?? "").toMatch(/invalid|SyntaxError/i);
    } finally {
      ws.close();
    }
  });

  it("requires raw to be a string", async () => {
    const ws = await openClient();
    try {
      const id = "req-2";
      const res = await sendConfigApply(ws, id, { gateway: { mode: "local" } });
      expect(res.ok).toBe(false);
      expect(res.error?.message ?? "").toContain("raw");
    } finally {
      ws.close();
    }
  });

  // [g1-patch] gate: config writes require the safety acknowledgement flag.
  it("refuses config.apply without acknowledged_skills_loaded", async () => {
    const ws = await openClient();
    try {
      ws.send(
        JSON.stringify({
          type: "req",
          id: "req-ack",
          method: "config.apply",
          params: { raw: "{}" },
        }),
      );
      const res = await onceMessage<{ ok: boolean; error?: { message?: string } }>(ws, (o) => {
        const msg = o as { type?: string; id?: string };
        return msg.type === "res" && msg.id === "req-ack";
      });
      expect(res.ok).toBe(false);
      expect(res.error?.message ?? "").toContain("acknowledged_skills_loaded");
      expect(res.error?.message ?? "").toContain("nano-config-safety");
    } finally {
      ws.close();
    }
  });
});
