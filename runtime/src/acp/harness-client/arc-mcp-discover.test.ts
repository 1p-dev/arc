import { describe, expect, it } from "vitest";
import type { HarnessMcpAnswer } from "../../mcp-server/harness-session/in-process.js";
import { ArcMcpRelay, type ArcMcpRelayDeps } from "./arc-mcp-relay.js";
import { relayArcMcpMessage, type McpRelayDeps } from "./mcp-over-acp.js";

/**
 * `server/discover`, Antigravity CLI's first MCP message (Ada's probe on host.example.com, 27 Nov 2026: unanswered, agy
 * dropped Arc's server after 5 s), gets the same answer through Arc's bridge and its relay as inside the ACP connection.
 */

const SESSION = "agent:antigravity:acp:discover-test";

type Asked = { message: Record<string, unknown>; harnessRun?: string };

/** The gateway's server, answering `initialize` as it does, and recording what it was asked. */
function gatewayServer(none = false) {
  const asked: Asked[] = [];
  const answer = async (params: Asked): Promise<HarnessMcpAnswer> => {
    asked.push(params);
    if (none) {
      return { kind: "none" };
    }
    return {
      kind: "answer",
      message: {
        jsonrpc: "2.0",
        id: params.message.id as number,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "player-one", version: "1" },
          instructions: "Report with manager_respond.",
        },
      },
    };
  };
  return { asked, answer };
}

/** One bridge connection to a relay over `answer`: its lines in, and the lines it answers with. */
function bridgeTo(answer: (params: Asked) => Promise<HarnessMcpAnswer>) {
  const relay = new ArcMcpRelay(SESSION, {
    answer: answer as ArcMcpRelayDeps["answer"],
    token: () => "eh_discover-fixture", // secret-scan-ok: a fixture, minted nowhere
    run: () => "hr_discover-fixture",
    catalogue: async () => undefined,
  });
  const written: string[] = [];
  const handler = relay.serverFor(relay.run())({
    write: async (data) => {
      written.push(Buffer.from(data).toString("utf8"));
    },
    close: () => {},
  });
  return {
    send: (value: unknown) => handler.onData(Buffer.from(`${JSON.stringify(value)}\n`)),
    answers: () =>
      written
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const DISCOVER_META = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } };

describe("server/discover through Arc's bridge", () => {
  it("is answered by the relay with the MCP-over-ACP answer, from the gateway's initialize", async () => {
    const overAcp = gatewayServer();
    const inside = await relayArcMcpMessage({
      sessionKey: SESSION,
      envelope: { serverId: "player-one:1", requestId: "m1", method: "server/discover", params: DISCOVER_META },
      deps: { answer: overAcp.answer as McpRelayDeps["answer"] },
    });

    const relayed = gatewayServer();
    const bridge = bridgeTo(relayed.answer);
    bridge.send({ jsonrpc: "2.0", id: 7, method: "server/discover", params: DISCOVER_META });
    await settle();

    expect(bridge.answers()).toEqual([{ jsonrpc: "2.0", id: 7, ...inside }]);
    expect(inside).toMatchObject({ result: { supportedVersions: ["2026-07-28"] } });
    // The gateway's server is asked its 2025 `initialize`, never `server/discover`, the same way on both routes.
    expect(relayed.asked.map((asked) => asked.message)).toEqual(overAcp.asked.map((asked) => asked.message));
    expect(relayed.asked[0]?.message).toMatchObject({ method: "initialize" });
    expect(relayed.asked[0]?.harnessRun).toBe("hr_discover-fixture");
  });

  it("is refused as any request is when the session has no Arc MCP now", async () => {
    const bridge = bridgeTo(gatewayServer(true).answer);
    bridge.send({ jsonrpc: "2.0", id: 8, method: "server/discover", params: DISCOVER_META });
    await settle();
    expect(bridge.answers()).toEqual([
      { jsonrpc: "2.0", id: 8, error: { code: -32002, message: "This session has no Player One MCP now." } },
    ]);
  });
});
