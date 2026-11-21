import { describe, expect, it } from "vitest";
import { MCP_BINDING_ERROR, type McpEnvelope, readMcpEnvelope, relayArcMcpMessage } from "./mcp-over-acp.js";

const TOKEN = "eh_session-credential-fixture-never-on-the-computer"; // secret-scan-ok: a fixture, no real credential
const ACCESS = { url: "http://127.0.0.1:18789/mcp", token: TOKEN };
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

/** The gateway's MCP route, answering each request with `answer(body)`. */
function route(answer: (body: Record<string, unknown>) => unknown, contentType = "application/json") {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    sent.push({ url, headers: init.headers as Record<string, string>, body });
    const payload = JSON.stringify(answer(body));
    const text = contentType === "text/event-stream" ? `event: message\ndata: ${payload}\n\n` : payload;
    return new Response(text, { headers: { "content-type": contentType } });
  }) as unknown as typeof globalThis.fetch;
  return { sent, deps: { fetch, access: () => ACCESS } };
}

function envelope(method: string, params: Record<string, unknown> = { _meta: META }): McpEnvelope {
  return { serverId: "player-one:1", requestId: "m1", method, params };
}

describe("Arc's MCP answered inside the ACP connection", () => {
  it("answers server/discover from the route's initialize, in the 2026 revision's shape", async () => {
    const { sent, deps } = route(() => ({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "player-one", version: "1" },
        instructions: "Report with manager_respond.",
      },
    }));
    const outcome = await relayArcMcpMessage({ sessionKey: "s", envelope: envelope("server/discover"), deps });
    expect(sent[0]?.body).toMatchObject({ method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(outcome).toEqual({
      result: {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: { listChanged: false } },
        instructions: "Report with manager_respond.",
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "player-one", version: "1" } },
      },
    });
  });

  it("passes a request on with the session's credential, here only, and none of the 2026 envelope", async () => {
    const { sent, deps } = route(() => ({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "manager_respond" }] } }));
    const outcome = await relayArcMcpMessage({
      sessionKey: "s",
      envelope: envelope("tools/list", { cursor: "c1", _meta: { ...META, progressToken: 7 } }),
      deps,
    });
    expect(outcome).toEqual({ result: { tools: [{ name: "manager_respond" }] } });
    expect(sent[0]?.url).toBe(ACCESS.url);
    expect(sent[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent[0]?.body).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { cursor: "c1", _meta: { progressToken: 7 } },
    });
    // The credential is in no answer that goes back to the computer.
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
  });

  it("reads an answer the route streams, and hands an MCP error back as the inner outcome", async () => {
    const { deps } = route(
      () => ({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool: rm_rf" } }),
      "text/event-stream",
    );
    expect(await relayArcMcpMessage({ sessionKey: "s", envelope: envelope("tools/call"), deps })).toEqual({
      error: { code: -32602, message: "Unknown tool: rm_rf" },
    });
  });

  it("refuses another protocol revision, and a session with no credential, before reaching the route", async () => {
    const { sent, deps } = route(() => ({ jsonrpc: "2.0", id: 1, result: {} }));
    const old = await relayArcMcpMessage({
      sessionKey: "s",
      envelope: envelope("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-06-18" } }),
      deps,
    });
    expect(old).toMatchObject({ error: { code: -32022 } });
    await expect(
      relayArcMcpMessage({
        sessionKey: "s",
        envelope: envelope("tools/list"),
        deps: { ...deps, access: () => undefined },
      }),
    ).rejects.toMatchObject({ code: MCP_BINDING_ERROR.serverUnavailable });
    expect(sent).toEqual([]);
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
