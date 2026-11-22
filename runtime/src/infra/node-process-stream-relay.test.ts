import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../logging/subsystem.js", () => {
  const logger = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return { createSubsystemLogger: () => logger };
});

import { openNodeProcessStream, type NodeProcessStreamDeps } from "./node-process-stream-client.js";
import { deliverNodeProcessStreamEvent, resetNodeProcessStreamsForTests } from "./node-process-streams.js";
import type { RelayConnection } from "./relay-connection.js";
import {
  SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
  SIDEKICK_PROCESS_STREAM_MAX_RELAY_CONNECTIONS,
  SIDEKICK_PROCESS_STREAM_RELAY_EVENT,
} from "./sidekick-process-stream.js";

/**
 * A process stream's relay socket, the gateway's end (`node-process-stream-relay.ts`, wired by
 * `node-process-stream-client.ts`): asked for at open, its connections' bytes handed to the server in order, its
 * answers written back from each connection's acknowledged offset, so a resend lands once. Hostile cases: a
 * computer that numbers too many connections, sends relay events on a stream without one, repeats or malforms them,
 * acknowledges bytes it was never sent, or answers no socket.
 */

const NODE = "node-relay";
const RELAY_PATH = "/home/sam/.cache/sidekick-relay-0123456789abcdef/s";

afterEach(() => {
  resetNodeProcessStreamsForTests();
});

type Call = { command: string; params: Record<string, unknown> };

function fakeComputer(opts: { relayPath?: unknown } = {}) {
  const calls: Call[] = [];
  const received = new Map<number, Buffer>();
  const state = { loseNextAnswer: false, closedConns: new Set<number>(), ackPastSent: false };
  let streamId = "";
  let seq = 0;
  const deps: NodeProcessStreamDeps = {
    connected: () => true,
    reconnectWindowMs: 1_000,
    renewMs: 60_000,
    invoke: async ({ command, params }) => {
      const p = params as Record<string, unknown>;
      calls.push({ command, params: p });
      if (command === "process.stream.open") {
        streamId = p.streamId as string;
        return {
          ok: true,
          payload: { streamId, pid: 1, ...(p.relay ? { relayPath: opts.relayPath ?? RELAY_PATH } : {}) },
        };
      }
      if (command === "process.stream.relay.write") {
        const conn = p.conn as number;
        if (state.closedConns.has(conn)) {
          return { ok: false, error: { code: "SIDEKICK_STREAM_RELAY_CLOSED", message: "closed" } };
        }
        const have = received.get(conn) ?? Buffer.alloc(0);
        const offset = p.offset as number;
        const data = Buffer.from(p.data as string, "base64");
        // Bytes already here land once: only what is past them is kept.
        const fresh = data.subarray(Math.max(0, have.byteLength - offset));
        received.set(conn, Buffer.concat([have, fresh]));
        const reached = received.get(conn)?.byteLength ?? 0;
        if (state.loseNextAnswer) {
          state.loseNextAnswer = false;
          return { ok: false, error: { code: "UNAVAILABLE", message: "answer lost" } };
        }
        return { ok: true, payload: { streamId, conn, offset: state.ackPastSent ? reached + 1_000 : reached } };
      }
      if (command === "process.stream.relay.close") {
        state.closedConns.add(p.conn as number);
        return { ok: true, payload: { streamId, conn: p.conn, closed: true } };
      }
      if (command === "process.stream.kill") {
        // As the companion does: the process ends, and its exit follows.
        seq += 1;
        void deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
          streamId,
          seq,
          exitCode: null,
          signal: null,
          reason: "killed",
        });
        return { ok: true, payload: { streamId, ended: true } };
      }
      return { ok: true, payload: { streamId } };
    },
  };
  const relayEvent = async (payload: Record<string, unknown>, at?: number) => {
    if (at === undefined) {
      seq += 1;
    }
    return await deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_RELAY_EVENT, {
      streamId,
      seq: at ?? seq,
      ...payload,
    });
  };
  const exit = async () => {
    seq += 1;
    return await deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
      streamId,
      seq,
      exitCode: 0,
      signal: null,
      reason: "exited",
    });
  };
  return { deps, calls, received, state, relayEvent, exit, id: () => streamId };
}

/** A relay server that records what each connection sent and lets a test answer or end it. */
function recordingServer() {
  const connections: Array<{ connection: RelayConnection; data: Buffer[]; closed: number }> = [];
  const serve = (connection: RelayConnection) => {
    const entry = { connection, data: [] as Buffer[], closed: 0 };
    connections.push(entry);
    return {
      onData: (data: Uint8Array) => entry.data.push(Buffer.from(data)),
      onClosed: () => {
        entry.closed += 1;
      },
    };
  };
  return { serve, connections };
}

const LAUNCH = {
  command: "npx",
  args: ["-y", "@zed-industries/codex-acp"],
  env: {},
  cwd: "/home/sam/.player-one/agents/c",
};

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("a process stream's relay socket, the gateway's end", () => {
  it("is asked for at open with its variable, greeting and session rule, and answers the socket's path", async () => {
    const computer = fakeComputer();
    const server = recordingServer();
    const stream = await openNodeProcessStream(computer.deps, NODE, {
      ...LAUNCH,
      relay: {
        env: "PLAYER_ONE_MCP_RELAY",
        greeting: Buffer.from('{"tools":[]}\n'),
        sameSession: true,
        serve: server.serve,
      },
    });
    expect(stream.relayPath).toBe(RELAY_PATH);
    expect(computer.calls[0]?.params.relay).toEqual({
      env: "PLAYER_ONE_MCP_RELAY",
      greeting: Buffer.from('{"tools":[]}\n').toString("base64"),
      sameSession: true,
    });
    await stream.stop();
  });

  it.each([
    ["no path", undefined],
    ["a relative path", "relay/s"],
    ["a path with a line break", "/tmp/a\nb"],
    ["a path too long for a socket", `/${"x".repeat(200)}`],
  ])("ends the stream and refuses when the computer answers %s", async (_label, relayPath) => {
    const computer = fakeComputer({ relayPath: relayPath ?? "" });
    const server = recordingServer();
    await expect(
      openNodeProcessStream(computer.deps, NODE, {
        ...LAUNCH,
        relay: { env: "PLAYER_ONE_MCP_RELAY", greeting: Buffer.alloc(0), sameSession: false, serve: server.serve },
      }),
    ).rejects.toMatchObject({ code: "SIDEKICK_STREAM_RELAY_FAILED" });
    await settle();
    expect(computer.calls.some((call) => call.command === "process.stream.kill")).toBe(true);
  });

  it("hands a connection's bytes to the server in order, and writes its answers back from that connection's offset", async () => {
    const computer = fakeComputer();
    const server = recordingServer();
    const stream = await openNodeProcessStream(computer.deps, NODE, {
      ...LAUNCH,
      relay: { env: "PLAYER_ONE_MCP_RELAY", greeting: Buffer.alloc(0), sameSession: false, serve: server.serve },
    });
    expect(await computer.relayEvent({ conn: 1, data: Buffer.from("one\n").toString("base64") })).toBe("delivered");
    expect(await computer.relayEvent({ conn: 1, data: Buffer.from("two\n").toString("base64") })).toBe("delivered");
    expect(Buffer.concat(server.connections[0]?.data ?? []).toString()).toBe("one\ntwo\n");
    await server.connections[0]?.connection.write(Buffer.from("answer-1\n"));
    // A lost answer: the write goes again from the same offset and lands once.
    computer.state.loseNextAnswer = true;
    await server.connections[0]?.connection.write(Buffer.from("answer-2\n"));
    expect(computer.received.get(1)?.toString()).toBe("answer-1\nanswer-2\n");
    const offsets = computer.calls
      .filter((call) => call.command === "process.stream.relay.write")
      .map((call) => call.params.offset);
    expect(offsets).toEqual([0, 9, 9]);
    await stream.stop();
  });

  it("never takes an acknowledgement of bytes it did not send", async () => {
    const computer = fakeComputer();
    const server = recordingServer();
    const stream = await openNodeProcessStream(computer.deps, NODE, {
      ...LAUNCH,
      relay: { env: "PLAYER_ONE_MCP_RELAY", greeting: Buffer.alloc(0), sameSession: false, serve: server.serve },
    });
    await computer.relayEvent({ conn: 1, data: Buffer.from("x\n").toString("base64") });
    computer.state.ackPastSent = true;
    await server.connections[0]?.connection.write(Buffer.from("abc\n"));
    computer.state.ackPastSent = false;
    await server.connections[0]?.connection.write(Buffer.from("def\n"));
    const writes = computer.calls.filter((call) => call.command === "process.stream.relay.write");
    expect(writes.map((call) => call.params.offset)).toEqual([0, 4]);
    await stream.stop();
  });

  it("ends a connection on both sides when the computer says it closed, and once only", async () => {
    const computer = fakeComputer();
    const server = recordingServer();
    const stream = await openNodeProcessStream(computer.deps, NODE, {
      ...LAUNCH,
      relay: { env: "PLAYER_ONE_MCP_RELAY", greeting: Buffer.alloc(0), sameSession: false, serve: server.serve },
    });
    await computer.relayEvent({ conn: 3, data: Buffer.from("hi\n").toString("base64") });
    await computer.relayEvent({ conn: 3, closed: true });
    expect(server.connections[0]?.closed).toBe(1);
    await expect(server.connections[0]?.connection.write(Buffer.from("late\n"))).rejects.toThrow();
    await stream.stop();
    expect(server.connections[0]?.closed).toBe(1);
  });

  it("tells the computer when the server ends a connection", async () => {
    const computer = fakeComputer();
    const server = recordingServer();
    const stream = await openNodeProcessStream(computer.deps, NODE, {
      ...LAUNCH,
      relay: { env: "PLAYER_ONE_MCP_RELAY", greeting: Buffer.alloc(0), sameSession: false, serve: server.serve },
    });
    await computer.relayEvent({ conn: 2, data: Buffer.from("x").toString("base64") });
    server.connections[0]?.connection.close();
    await settle();
    expect(
      computer.calls.filter((call) => call.command === "process.stream.relay.close").map((call) => call.params.conn),
    ).toEqual([2]);
    await stream.stop();
  });

  it("closes, unserved, any connection past the bound a computer numbers", async () => {
    const computer = fakeComputer();
    const server = recordingServer();
    const stream = await openNodeProcessStream(computer.deps, NODE, {
      ...LAUNCH,
      relay: { env: "PLAYER_ONE_MCP_RELAY", greeting: Buffer.alloc(0), sameSession: false, serve: server.serve },
    });
    for (let conn = 1; conn <= SIDEKICK_PROCESS_STREAM_MAX_RELAY_CONNECTIONS + 2; conn += 1) {
      await computer.relayEvent({ conn, data: Buffer.from("x").toString("base64") });
    }
    await settle();
    expect(server.connections).toHaveLength(SIDEKICK_PROCESS_STREAM_MAX_RELAY_CONNECTIONS);
    const closed = computer.calls
      .filter((call) => call.command === "process.stream.relay.close")
      .map((call) => call.params.conn);
    expect(closed).toEqual([
      SIDEKICK_PROCESS_STREAM_MAX_RELAY_CONNECTIONS + 1,
      SIDEKICK_PROCESS_STREAM_MAX_RELAY_CONNECTIONS + 2,
    ]);
    await stream.stop();
  });

  it("hands on a repeated relay event once", async () => {
    const computer = fakeComputer();
    const server = recordingServer();
    const stream = await openNodeProcessStream(computer.deps, NODE, {
      ...LAUNCH,
      relay: { env: "PLAYER_ONE_MCP_RELAY", greeting: Buffer.alloc(0), sameSession: false, serve: server.serve },
    });
    await computer.relayEvent({ conn: 1, data: Buffer.from("tools/call\n").toString("base64") });
    expect(await computer.relayEvent({ conn: 1, data: Buffer.from("tools/call\n").toString("base64") }, 1)).toBe(
      "delivered",
    );
    expect(Buffer.concat(server.connections[0]?.data ?? []).toString()).toBe("tools/call\n");
    await stream.stop();
  });

  it("ends every connection when the stream ends", async () => {
    const computer = fakeComputer();
    const server = recordingServer();
    await openNodeProcessStream(computer.deps, NODE, {
      ...LAUNCH,
      relay: { env: "PLAYER_ONE_MCP_RELAY", greeting: Buffer.alloc(0), sameSession: false, serve: server.serve },
    });
    await computer.relayEvent({ conn: 1, data: Buffer.from("a").toString("base64") });
    await computer.relayEvent({ conn: 2, data: Buffer.from("b").toString("base64") });
    await computer.exit();
    expect(server.connections.map((entry) => entry.closed)).toEqual([1, 1]);
    // After the end, nothing more is this stream's.
    expect(await computer.relayEvent({ conn: 1, data: Buffer.from("c").toString("base64") })).toBe("unknown");
  });

  it("breaks a stream opened without a relay on a relay event, which an honest companion never sends", async () => {
    const computer = fakeComputer();
    const stream = await openNodeProcessStream(computer.deps, NODE, LAUNCH);
    expect(await computer.relayEvent({ conn: 1, data: Buffer.from("x").toString("base64") })).toBe("unknown");
    expect(await stream.exited).toBeNull();
    expect(stream.endReason()).toBe("broken");
  });

  it.each([
    ["connection 0", { conn: 0, data: "eA==" }],
    ["a connection past a u32", { conn: 2 ** 32, data: "eA==" }],
    ["a fraction", { conn: 1.5, data: "eA==" }],
    ["bytes and an end at once", { conn: 1, data: "eA==", closed: true }],
    ["neither bytes nor an end", { conn: 1 }],
    ["more bytes than an event carries", { conn: 1, data: "A".repeat(200_000) }],
  ])("breaks the stream on %s", async (_label, payload) => {
    const computer = fakeComputer();
    const server = recordingServer();
    const stream = await openNodeProcessStream(computer.deps, NODE, {
      ...LAUNCH,
      relay: { env: "PLAYER_ONE_MCP_RELAY", greeting: Buffer.alloc(0), sameSession: false, serve: server.serve },
    });
    expect(await computer.relayEvent(payload)).toBe("unknown");
    expect(stream.endReason()).toBe("broken");
    expect(server.connections).toHaveLength(0);
  });

  it("answers a relay event from another computer as no stream of its own", async () => {
    const computer = fakeComputer();
    const server = recordingServer();
    const stream = await openNodeProcessStream(computer.deps, NODE, {
      ...LAUNCH,
      relay: { env: "PLAYER_ONE_MCP_RELAY", greeting: Buffer.alloc(0), sameSession: false, serve: server.serve },
    });
    const elsewhere = await deliverNodeProcessStreamEvent("node-other", SIDEKICK_PROCESS_STREAM_RELAY_EVENT, {
      streamId: computer.id(),
      seq: 1,
      conn: 1,
      data: Buffer.from("x").toString("base64"),
    });
    expect(elsewhere).toBe("unknown");
    expect(server.connections).toHaveLength(0);
    expect(stream.endReason()).toBeUndefined();
    await stream.stop();
  });
});
