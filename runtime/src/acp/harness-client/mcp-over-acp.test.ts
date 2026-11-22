import { describe, expect, it } from "vitest";
import type { HarnessMcpAnswer } from "../../mcp-server/harness-session/in-process.js";
import {
  MCP_BINDING_ERROR,
  type McpEnvelope,
  type McpRelayDeps,
  readMcpEnvelope,
  relayArcMcpMessage,
} from "./mcp-over-acp.js";

const SESSION = "agent:claude:acp:over-acp";
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

type Asked = { sessionKey: string; message: Record<string, unknown> };

/** Arc's MCP door inside the gateway, answering each request with `answer(message)`, or as none. */
function door(answer: (message: Record<string, unknown>) => unknown, none = false) {
  const asked: Asked[] = [];
  const deps: McpRelayDeps = {
    answer: (async (params: Asked): Promise<HarnessMcpAnswer> => {
      asked.push(params);
      return none
        ? { kind: "none" }
        : {
            kind: "answer",
            message: answer(params.message) as NonNullable<Extract<HarnessMcpAnswer, { kind: "answer" }>["message"]>,
          };
    }) as McpRelayDeps["answer"],
  };
  return { asked, deps };
}

function envelope(method: string, params: Record<string, unknown> = { _meta: META }): McpEnvelope {
  return { serverId: "player-one:1", requestId: "m1", method, params };
}

describe("Arc's MCP answered inside the ACP connection", () => {
  it("answers server/discover from the server's initialize, in the 2026 revision's shape", async () => {
    const { asked, deps } = door(() => ({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "player-one", version: "1" },
        instructions: "Report with manager_respond.",
      },
    }));
    const outcome = await relayArcMcpMessage({ sessionKey: SESSION, envelope: envelope("server/discover"), deps });
    expect(asked[0]?.message).toMatchObject({ method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(outcome).toEqual({
      result: {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: { listChanged: false } },
        instructions: "Report with manager_respond.",
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "player-one", version: "1" } },
      },
    });
  });

  it("passes a request on as the session, inside the gateway, with none of the 2026 envelope", async () => {
    const { asked, deps } = door(() => ({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "manager_respond" }] } }));
    const outcome = await relayArcMcpMessage({
      sessionKey: SESSION,
      envelope: envelope("tools/list", { cursor: "c1", _meta: { ...META, progressToken: 7 } }),
      deps,
    });
    expect(outcome).toEqual({ result: { tools: [{ name: "manager_respond" }] } });
    expect(asked).toEqual([
      {
        sessionKey: SESSION,
        message: { jsonrpc: "2.0", id: 1, method: "tools/list", params: { cursor: "c1", _meta: { progressToken: 7 } } },
      },
    ]);
  });

  it("hands an MCP error back as the inner outcome", async () => {
    const { deps } = door(() => ({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool: rm_rf" } }));
    expect(await relayArcMcpMessage({ sessionKey: SESSION, envelope: envelope("tools/call"), deps })).toEqual({
      error: { code: -32602, message: "Unknown tool: rm_rf" },
    });
  });

  it("refuses another protocol revision before reaching the door, and a session with no credential plainly", async () => {
    const { asked, deps } = door(() => ({ jsonrpc: "2.0", id: 1, result: {} }));
    const old = await relayArcMcpMessage({
      sessionKey: SESSION,
      envelope: envelope("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-06-18" } }),
      deps,
    });
    expect(old).toMatchObject({ error: { code: -32022 } });
    expect(asked).toEqual([]);
    const none = door(() => ({}), true);
    await expect(
      relayArcMcpMessage({ sessionKey: SESSION, envelope: envelope("tools/list"), deps: none.deps }),
    ).rejects.toMatchObject({ code: MCP_BINDING_ERROR.serverUnavailable });
  });

  it("refuses an mcp/message that is not one", () => {
    for (const params of [
      {},
      { serverId: 1, requestId: "r", method: "tools/list" },
      { serverId: "s", requestId: {}, method: "tools/list" },
      { serverId: "s", requestId: "r", method: "tools/list\nX-Injected: 1" },
      { serverId: "s", requestId: "r", method: "" },
      { serverId: "s", requestId: "r", method: "tools/list", params: ["x"] },
    ]) {
      expect(() => readMcpEnvelope(params), JSON.stringify(params)).toThrow();
    }
    expect(readMcpEnvelope({ serverId: "s", requestId: 3, method: "ping" })).toEqual({
      serverId: "s",
      requestId: 3,
      method: "ping",
    });
  });
});
