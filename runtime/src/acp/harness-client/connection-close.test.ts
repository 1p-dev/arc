import { describe, expect, it } from "vitest";
import { HARNESS_CLOSE_GRACE_MS, HarnessConnection } from "./connection.js";
import type { AcpChannel, AcpTransport } from "./transport.js";

/**
 * A stop closes the adapter's open sessions over ACP first (`session/close`), with a short grace, and only then ends
 * its process: what a Windows computer, which ends a process at once, needs to let agy save its conversation.
 */

type Event = string;

/** An adapter in memory: it answers ACP as `options` say and records, in order, what it was sent and the stop. */
function adapter(options: { close: boolean; answerClose: boolean; describeEnd?: () => string | undefined }) {
  const events: Event[] = [];
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const clientWriter = toClient.writable.getWriter();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffered = "";
  let resolveExit: (code: number | null) => void = () => {};
  const exited = new Promise<number | null>((resolve) => {
    resolveExit = resolve;
  });
  let session = 0;
  const reply = (id: unknown, result: unknown) =>
    void clientWriter.write(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`));
  const stdin = new WritableStream<Uint8Array>({
    write(chunk) {
      buffered += decoder.decode(chunk, { stream: true });
      for (let at = buffered.indexOf("\n"); at !== -1; at = buffered.indexOf("\n")) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        const message = JSON.parse(line) as { id?: unknown; method?: string; params?: { sessionId?: string } };
        if (!message.method) {
          continue;
        }
        events.push(message.method === "session/close" ? `close ${message.params?.sessionId}` : message.method);
        if (message.method === "initialize") {
          reply(message.id, {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: options.close ? { close: {} } : {} },
          });
        } else if (message.method === "session/new") {
          session += 1;
          reply(message.id, { sessionId: `s-${session}` });
        } else if (message.method === "session/close" && options.answerClose) {
          reply(message.id, {});
        }
      }
    },
  });
  const channel: AcpChannel = {
    stdin,
    stdout: toClient.readable,
    exited,
    ...(options.describeEnd ? { describeEnd: options.describeEnd } : {}),
    stop: async () => {
      events.push("stop");
      await clientWriter.close().catch(() => {});
      resolveExit(null);
    },
  };
  const transport: AcpTransport = { open: async () => channel };
  const closeStdoutOnly = async () => {
    await clientWriter.close().catch(() => {});
  };
  const exitChannelOnly = (code: number | null = 0) => {
    resolveExit(code);
  };
  return { transport, events, closeStdoutOnly, exitChannelOnly };
}

async function connect(transport: AcpTransport, closeGraceMs?: number) {
  return await HarnessConnection.open({
    transport,
    launch: { command: "fake", args: [], env: {}, cwd: "/" },
    label: "fake",
    ...(closeGraceMs !== undefined ? { closeGraceMs } : {}),
  });
}

describe("a harness connection's stop", () => {
  it("sends session/close for each open session before it ends the process", async () => {
    const { transport, events } = adapter({ close: true, answerClose: true });
    const connection = await connect(transport);
    await connection.request("session/new", { cwd: "/", mcpServers: [] });
    await connection.request("session/new", { cwd: "/", mcpServers: [] });
    await connection.stop();
    expect(events).toEqual(["initialize", "session/new", "session/new", "close s-1", "close s-2", "stop"]);
  });

  it("gives an adapter that does not answer the grace, then ends it", async () => {
    const { transport, events } = adapter({ close: true, answerClose: false });
    const connection = await connect(transport, 50);
    await connection.request("session/new", { cwd: "/", mcpServers: [] });
    const started = Date.now();
    await connection.stop();
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(events.slice(-2)).toEqual(["close s-1", "stop"]);
    expect(HARNESS_CLOSE_GRACE_MS).toBe(2_000);
  });

  it("closes no session twice, and none on an adapter that cannot close one", async () => {
    const closing = adapter({ close: true, answerClose: true });
    const connection = await connect(closing.transport);
    await connection.request("session/new", { cwd: "/", mcpServers: [] });
    await connection.request("session/close", { sessionId: "s-1" });
    await connection.stop();
    expect(closing.events.filter((event) => event.startsWith("close"))).toEqual(["close s-1"]);

    const plain = adapter({ close: false, answerClose: true });
    const other = await connect(plain.transport);
    await other.request("session/new", { cwd: "/", mcpServers: [] });
    await other.stop();
    expect(plain.events).toEqual(["initialize", "session/new", "stop"]);
  });
});

describe("a harness connection replaced for the same session", () => {
  it("is ended without session/close, since the session goes on in the next process", async () => {
    const { transport, events } = adapter({ close: true, answerClose: true });
    const connection = await connect(transport);
    await connection.request("session/new", { cwd: "/", mcpServers: [] });
    await connection.stop({ replaced: true });
    expect(events).toEqual(["initialize", "session/new", "stop"]);
  });
});

describe("a harness connection whose RPC peer closes before the process exits", () => {
  it("stops the underlying channel immediately rather than waiting for lease expiry", async () => {
    const { transport, events, closeStdoutOnly } = adapter({ close: true, answerClose: true });
    const connection = await connect(transport);
    await closeStdoutOnly();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(connection.alive).toBe(false);
    expect(events).toEqual(["initialize", "stop"]);
  });

  it("does not call channel.stop when the channel already exited first", async () => {
    const { transport, events, closeStdoutOnly, exitChannelOnly } = adapter({ close: true, answerClose: true });
    const connection = await connect(transport);
    exitChannelOnly(0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await closeStdoutOnly();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(connection.alive).toBe(false);
    expect(events).toEqual(["initialize"]);
  });
});

describe("a harness connection whose process ends on its own", () => {
  /** Ends the adapter's process mid-turn and answers the reason a listening session hears. */
  async function lostReason(options: { code: number | null; describeEnd?: () => string | undefined }) {
    const { transport, exitChannelOnly } = adapter({
      close: true,
      answerClose: true,
      ...(options.describeEnd ? { describeEnd: options.describeEnd } : {}),
    });
    const connection = await connect(transport);
    const reasons: string[] = [];
    connection.listen("s-1", { update: () => {}, lost: (reason) => reasons.push(reason), readOnly: true });
    exitChannelOnly(options.code);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return reasons;
  }

  it("names the transport's reason when it gives one, such as a lost Sidekick link", async () => {
    expect(await lostReason({ code: null, describeEnd: () => "the link to Sidekick on Sam's Mac was lost" })).toEqual([
      "the link to Sidekick on Sam's Mac was lost",
    ]);
  });

  it("keeps the exit-code wording byte for byte where the transport has nothing to add", async () => {
    expect(await lostReason({ code: null })).toEqual(["the adapter exited (code none)"]);
    expect(await lostReason({ code: 1 })).toEqual(["the adapter exited (code 1)"]);
    expect(await lostReason({ code: 1, describeEnd: () => undefined })).toEqual(["the adapter exited (code 1)"]);
    expect(await lostReason({ code: null, describeEnd: () => undefined })).toEqual(["the adapter exited (code none)"]);
  });
});
