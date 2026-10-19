import type { ListSessionsRequest } from "@agentclientprotocol/sdk";
import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "../gateway/client.js";
import { createInMemorySessionStore } from "./session.js";
import { AcpGatewayAgent } from "./translator.js";
import { createAcpConnection, createAcpGateway } from "./translator.test-helpers.js";

/**
 * ACP's session list pages by the gateway's cursor. It used to ask for one
 * page and always answer `nextCursor: null`, so a client could never see past
 * the first hundred sessions.
 */
function createAgent(pages: Array<{ sessions: Array<{ key: string }>; nextCursor?: string }>) {
  let page = 0;
  const request = vi.fn(async (method: string) => {
    if (method === "sessions.list") {
      const answer = pages[page] ?? { sessions: [] };
      page += 1;
      return { ts: 0, path: "(multiple)", total: 0, count: answer.sessions.length, defaults: {}, ...answer };
    }
    return {};
  });
  const agent = new AcpGatewayAgent(
    createAcpConnection(),
    createAcpGateway(request as unknown as GatewayClient["request"]),
    { sessionStore: createInMemorySessionStore() },
  );
  return { agent, request };
}

describe("acp session list paging", () => {
  it("passes the gateway's next cursor out, and the client's cursor back in", async () => {
    const { agent, request } = createAgent([
      { sessions: [{ key: "agent:main:a" }], nextCursor: "gateway-cursor-1" },
      { sessions: [{ key: "agent:main:b" }] },
    ]);

    const first = await agent.unstable_listSessions({ cwd: "/tmp" } as ListSessionsRequest);
    expect(first.sessions.map((s) => s.sessionId)).toEqual(["agent:main:a"]);
    expect(first.nextCursor).toBe("gateway-cursor-1");

    const second = await agent.unstable_listSessions({ cwd: "/tmp", cursor: first.nextCursor } as ListSessionsRequest);
    expect(second.sessions.map((s) => s.sessionId)).toEqual(["agent:main:b"]);
    expect(second.nextCursor).toBeNull();

    expect(request).toHaveBeenNthCalledWith(1, "sessions.list", { limit: 100, cursor: undefined });
    expect(request).toHaveBeenNthCalledWith(2, "sessions.list", { limit: 100, cursor: "gateway-cursor-1" });
  });
});
