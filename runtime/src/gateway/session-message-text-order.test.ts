import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type WebSocket from "ws";
import { emitAgentEvent } from "../infra/agent-events.js";
import { rawDataToString } from "../infra/ws.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { testState } from "./test-helpers.mocks.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  onceMessage,
  rpcReq,
  writeSessionStore,
} from "./test-helpers.server.js";

// A reply's text frames are held up to one coalescing window at the gateway.
// Its durable session.message row, and the next row of a message that lands
// mid-turn, must never reach a browser ahead of that held text: the chat would
// show the reply twice until the late frame is reconciled (T-2b3c040beefb,
// seen on mai: reply at seq 10039, the operator's message 3 ms later at 10040).

// Full boot: the transcript listener is not subscribed in the minimal boot.
installGatewayTestHooks({ minimalGateway: false });

const MAIN = "agent:main:main";
const WORKER = "agent:main:worker";
const cleanupDirs: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

type WireFrame = { event: string; label: string };

async function seedStore(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-text-order-"));
  cleanupDirs.push(dir);
  const storePath = path.join(dir, "sessions.json");
  testState.sessionStorePath = storePath;
  await writeSessionStore({
    entries: {
      main: { sessionId: "sess-main", updatedAt: Date.now() },
      worker: { sessionId: "sess-worker", updatedAt: Date.now() },
    },
    storePath,
  });
  return path.join(dir, "sess-main.jsonl");
}

/** Every agent text frame and session.message row a socket sees, in arrival order. */
function recordWire(ws: WebSocket): WireFrame[] {
  const frames: WireFrame[] = [];
  ws.on("message", (data) => {
    const obj = JSON.parse(rawDataToString(data)) as {
      type?: string;
      event?: string;
      payload?: { runId?: string; stream?: string; data?: { text?: unknown }; messageId?: unknown };
    };
    if (obj.type !== "event") {
      return;
    }
    if (obj.event === "agent" && obj.payload?.stream === "assistant") {
      frames.push({ event: "agent", label: `${obj.payload.runId}:${String(obj.payload.data?.text)}` });
    } else if (obj.event === "session.message") {
      frames.push({ event: "session.message", label: String(obj.payload?.messageId) });
    }
  });
  return frames;
}

function streamText(runId: string, sessionKey: string, text: string, delta: string) {
  emitAgentEvent({ runId, sessionKey, stream: "assistant", data: { text, delta } });
}

function publishRow(sessionFile: string, messageId: string, role: "assistant" | "user", content: string) {
  emitSessionTranscriptUpdate({
    sessionFile,
    sessionKey: MAIN,
    message: { role, content },
    messageId,
  });
}

async function openSubscribed(harness: Awaited<ReturnType<typeof createGatewaySuiteHarness>>) {
  const ws = await harness.openWs();
  await connectOk(ws, { scopes: ["operator.read"] });
  await rpcReq(ws, "sessions.messages.subscribe", { key: MAIN });
  return ws;
}

/** Wait for a row the socket must see; the frames recorded before it are what the test reads. */
async function untilRow(ws: WebSocket, messageId: string) {
  await onceMessage(
    ws,
    (message) =>
      message.type === "event" &&
      message.event === "session.message" &&
      (message.payload as { messageId?: string } | undefined)?.messageId === messageId,
  );
}

describe("held agent text and session.message order on the wire", () => {
  test("a held text frame goes out before the session's next session.message row", async () => {
    const sessionFile = await seedStore();
    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await openSubscribed(harness);
      try {
        const wire = recordWire(ws);
        streamText("run-order-1", MAIN, "Hello", "Hello");
        streamText("run-order-1", MAIN, "Hello there", " there");
        const seen = untilRow(ws, "reply-1");
        publishRow(sessionFile, "reply-1", "assistant", "Hello there");
        await seen;

        expect(wire.map((frame) => frame.label)).toEqual(["run-order-1:Hello", "run-order-1:Hello there", "reply-1"]);
      } finally {
        ws.close();
      }
    } finally {
      await harness.close();
    }
  });

  test("mai's case: held reply text, then the reply row and a mid-turn operator row inside one window", async () => {
    const sessionFile = await seedStore();
    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await openSubscribed(harness);
      try {
        const wire = recordWire(ws);
        streamText("run-order-2", MAIN, "Done", "Done");
        streamText("run-order-2", MAIN, "Done. All green.", ". All green.");
        const seen = untilRow(ws, "operator-10040");
        publishRow(sessionFile, "reply-10039", "assistant", "Done. All green.");
        publishRow(sessionFile, "operator-10040", "user", "one more thing");
        await seen;

        expect(wire.map((frame) => frame.label)).toEqual([
          "run-order-2:Done",
          "run-order-2:Done. All green.",
          "reply-10039",
          "operator-10040",
        ]);
      } finally {
        ws.close();
      }
    } finally {
      await harness.close();
    }
  });

  test("with nothing held, a row adds no frames and another session's held text keeps its own window", async () => {
    const sessionFile = await seedStore();
    const harness = await createGatewaySuiteHarness();
    try {
      const ws = await openSubscribed(harness);
      try {
        const wire = recordWire(ws);
        // MAIN streams one chunk: sent on the leading edge, nothing held.
        streamText("run-main", MAIN, "Hi", "Hi");
        // WORKER holds its second chunk.
        streamText("run-worker", WORKER, "Working", "Working");
        streamText("run-worker", WORKER, "Working on it", " on it");
        const seen = untilRow(ws, "reply-main");
        publishRow(sessionFile, "reply-main", "assistant", "Hi");
        await seen;

        expect(wire.map((frame) => frame.label)).toEqual(["run-main:Hi", "run-worker:Working", "reply-main"]);

        // The worker's held text still arrives, on its own timer.
        await onceMessage(
          ws,
          (message) =>
            message.type === "event" &&
            message.event === "agent" &&
            (message.payload as { runId?: string } | undefined)?.runId === "run-worker",
        );
        expect(wire.map((frame) => frame.label)).toEqual([
          "run-main:Hi",
          "run-worker:Working",
          "reply-main",
          "run-worker:Working on it",
        ]);
      } finally {
        ws.close();
      }
    } finally {
      await harness.close();
    }
  });
});
