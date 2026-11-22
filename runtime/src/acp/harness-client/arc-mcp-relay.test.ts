import { describe, expect, it, vi } from "vitest";
import type { HarnessMcpAnswer } from "../../mcp-server/harness-session/in-process.js";
import {
  ARC_MCP_RELAY_ERROR,
  ARC_MCP_RELAY_MAX_IN_FLIGHT,
  ARC_MCP_RELAY_MAX_LINE_BYTES,
  ArcMcpRelay,
  type ArcMcpRelayDeps,
} from "./arc-mcp-relay.js";

/**
 * The gateway's end of Arc's MCP bridge (`arc-mcp-relay.ts`): every line is answered as the session the relay was made
 * for, whatever it says, through the gateway's own door (doubled here); oversized lines end the connection; requests
 * are bounded, cancellable and never answered twice.
 */

const SESSION = "agent:codex:acp:relay-test";

type Asked = { sessionKey: string; message: Record<string, unknown>; signal?: AbortSignal };

function relayWith(answer: (asked: Asked) => Promise<HarnessMcpAnswer>, deps: Partial<ArcMcpRelayDeps> = {}) {
  const asked: Asked[] = [];
  const relay = new ArcMcpRelay(SESSION, {
    answer: (async (params: Asked) => {
      asked.push(params);
      return await answer(params);
    }) as ArcMcpRelayDeps["answer"],
    token: () => "eh_relay-fixture", // secret-scan-ok: a fixture, minted nowhere
    catalogue: async () => undefined,
    ...deps,
  });
  return { relay, asked };
}

function connection(relay: ArcMcpRelay) {
  const written: string[] = [];
  let closed = 0;
  const handler = relay.serve({
    write: async (data) => {
      written.push(Buffer.from(data).toString("utf8"));
    },
    close: () => {
      closed += 1;
    },
  });
  const send = (value: unknown) =>
    handler.onData(Buffer.from(`${typeof value === "string" ? value : JSON.stringify(value)}\n`));
  return {
    handler,
    send,
    answers: () =>
      written
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    closed: () => closed,
  };
}

const echo = async (asked: Asked): Promise<HarnessMcpAnswer> => ({
  kind: "answer",
  message: { jsonrpc: "2.0", id: asked.message.id as number, result: { method: asked.message.method } },
});

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("the gateway's end of Arc's MCP bridge", () => {
  it("answers each request as the session it was made for, whatever the line names", async () => {
    const { relay, asked } = relayWith(echo);
    const conn = connection(relay);
    conn.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "context_search",
        arguments: { sessionKey: "agent:main:main" },
        _meta: { sessionKey: "agent:other:acp:x" },
      },
    });
    await settle();
    expect(asked.map((entry) => entry.sessionKey)).toEqual([SESSION]);
    expect(conn.answers()).toEqual([{ jsonrpc: "2.0", id: 1, result: { method: "tools/call" } }]);
  });

  it("puts a line split across chunks together, and answers lines that came in one chunk one by one", async () => {
    const { relay } = relayWith(echo);
    const conn = connection(relay);
    const first = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "a" });
    conn.handler.onData(Buffer.from(first.slice(0, 10)));
    conn.handler.onData(Buffer.from(`${first.slice(10)}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "b" })}\n`));
    await settle();
    expect(conn.answers().map((answer) => answer.id)).toEqual([1, 2]);
  });

  it("ends the connection on a line over the body cap, and asks nothing for it", async () => {
    const { relay, asked } = relayWith(echo);
    const conn = connection(relay);
    conn.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { pad: "x".repeat(ARC_MCP_RELAY_MAX_LINE_BYTES) },
    });
    await settle();
    expect(asked).toHaveLength(0);
    expect(conn.closed()).toBe(1);
    // Nothing after the end is read.
    conn.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    await settle();
    expect(asked).toHaveLength(0);
  });

  it("ends the connection when an unended line grows past the cap, without waiting for its newline", () => {
    const { relay, asked } = relayWith(echo);
    const conn = connection(relay);
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    for (let sent = 0; sent <= ARC_MCP_RELAY_MAX_LINE_BYTES; sent += chunk.byteLength) {
      conn.handler.onData(chunk);
    }
    expect(conn.closed()).toBe(1);
    expect(asked).toHaveLength(0);
  });

  it("refuses requests past the in-flight bound one by one, and takes more once they are answered", async () => {
    const releases: Array<() => void> = [];
    const { relay, asked } = relayWith(
      (entry) =>
        new Promise<HarnessMcpAnswer>((resolve) => {
          releases.push(() =>
            resolve({ kind: "answer", message: { jsonrpc: "2.0", id: entry.message.id as number, result: {} } }),
          );
        }),
    );
    const conn = connection(relay);
    for (let id = 1; id <= ARC_MCP_RELAY_MAX_IN_FLIGHT + 2; id += 1) {
      conn.send({ jsonrpc: "2.0", id, method: "tools/call" });
    }
    await settle();
    expect(asked).toHaveLength(ARC_MCP_RELAY_MAX_IN_FLIGHT);
    const busy = conn
      .answers()
      .filter((answer) => (answer.error as { code?: number } | undefined)?.code === ARC_MCP_RELAY_ERROR.busy);
    expect(busy.map((answer) => answer.id)).toEqual([ARC_MCP_RELAY_MAX_IN_FLIGHT + 1, ARC_MCP_RELAY_MAX_IN_FLIGHT + 2]);
    for (const release of releases.splice(0)) {
      release();
    }
    await settle();
    conn.send({ jsonrpc: "2.0", id: 99, method: "ping" });
    await settle();
    expect(asked).toHaveLength(ARC_MCP_RELAY_MAX_IN_FLIGHT + 1);
  });

  it("lets a request the bridge cancels go, and never answers it", async () => {
    let release: (() => void) | undefined;
    const { relay, asked } = relayWith(
      (entry) =>
        new Promise<HarnessMcpAnswer>((resolve) => {
          release = () =>
            resolve({ kind: "answer", message: { jsonrpc: "2.0", id: entry.message.id as number, result: {} } });
        }),
    );
    const conn = connection(relay);
    conn.send({ jsonrpc: "2.0", id: 5, method: "tools/call" });
    await settle();
    conn.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 5 } });
    await settle();
    expect(asked[0]?.signal?.aborted).toBe(true);
    release?.();
    await settle();
    expect(conn.answers()).toEqual([]);
  });

  it("answers a request that is not one Arc's MCP takes with an error, and a bad notification with nothing", async () => {
    const { relay, asked } = relayWith(echo);
    const conn = connection(relay);
    conn.send({ jsonrpc: "2.0", id: 3, method: 42 });
    conn.send({ jsonrpc: "2.0", id: 4, result: {} });
    conn.send([{ jsonrpc: "2.0", id: 6, method: "a" }]);
    conn.send({ jsonrpc: "2.0", method: "x\ny" });
    conn.send("not json");
    await settle();
    expect(asked).toHaveLength(0);
    expect(conn.answers().map((answer) => [answer.id, (answer.error as { code?: number }).code])).toEqual([
      [3, ARC_MCP_RELAY_ERROR.invalidRequest],
      [4, ARC_MCP_RELAY_ERROR.invalidRequest],
    ]);
  });

  it("says the session has no Arc MCP when its credential is gone", async () => {
    const { relay } = relayWith(async () => ({ kind: "none" }));
    const conn = connection(relay);
    conn.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    await settle();
    expect(conn.answers()).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        error: { code: ARC_MCP_RELAY_ERROR.unavailable, message: "This session has no Player One MCP now." },
      },
    ]);
  });

  it("says nothing of a failure but that it failed", async () => {
    const { relay } = relayWith(async () => {
      throw new Error("secret detail eh_leak"); // secret-scan-ok: a fixture
    });
    const conn = connection(relay);
    conn.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    await settle();
    expect(JSON.stringify(conn.answers())).not.toContain("eh_leak");
    expect(conn.answers()[0]?.error).toEqual({
      code: ARC_MCP_RELAY_ERROR.internal,
      message: "Player One's MCP failed to answer.",
    });
  });

  it("greets with the catalogue only beside the credential it was asked with", async () => {
    let token = "eh_first"; // secret-scan-ok: a fixture
    const catalogue = vi.fn(async () => ({
      protocolVersion: "2025-06-18",
      capabilities: {},
      tools: [{ name: "journal" }],
    }));
    const { relay } = relayWith(echo, { token: () => token, catalogue });
    expect(JSON.parse(relay.greeting().toString())).toEqual({});
    await relay.prepare();
    await relay.prepare();
    expect(catalogue).toHaveBeenCalledTimes(1);
    expect(JSON.parse(relay.greeting().toString())).toMatchObject({ tools: [{ name: "journal" }] });
    token = "eh_minted-again"; // secret-scan-ok: a fixture
    expect(JSON.parse(relay.greeting().toString())).toEqual({});
    expect(relay.greeting().toString()).not.toContain("eh_");
  });

  it("ends every connection and lets their requests go when the session's relay is closed", async () => {
    const { relay, asked } = relayWith(() => new Promise<HarnessMcpAnswer>(() => {}));
    const one = connection(relay);
    const two = connection(relay);
    one.send({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    await settle();
    relay.closeAll();
    expect(one.closed()).toBe(1);
    expect(two.closed()).toBe(1);
    expect(asked[0]?.signal?.aborted).toBe(true);
  });
});
