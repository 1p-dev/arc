import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiKey, mintApiKeyId } from "../gateway/api-keys-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { MCP_BUDGET } from "./budget.js";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  resetHarnessSessionCredentialsForTests,
  revokeHarnessSessionCredential,
} from "./harness-session/credential.js";
import { mcpHttpHandler, resetMcpRateLimitsForTests } from "./http-route.js";
import { harnessSessionInstructions } from "./instructions.js";

/**
 * `/mcp` for a harness session Player One started, over real HTTP with the
 * real MCP client (`harness-session/`). The delivery itself and the session's
 * standing are doubled: they have tests of their own
 * (`gateway/server-methods/chat.harness-session-report.test.ts`,
 * `harness-session/standing.test.ts`). This file is about who gets in with a
 * session's credential, what it sees, and where its one tool sends.
 */

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../gateway/server-plugins.js", () => ({ dispatchGatewayMethodAs: dispatch }));
vi.mock("../flowdown/runtime/contacts.js", () => ({ getContact: vi.fn((id: string) => ({ id, handle: "c-7kq2" })) }));

const report = vi.hoisted(() =>
  vi.fn(async (params: { speaker: { starterSessionKey: string } }) => ({
    ok: true as const,
    payload: { status: "started" as const, sessionKey: params.speaker.starterSessionKey, cursor: 0 },
  })),
);
vi.mock("../gateway/server-methods/chat-send-harness.js", () => ({ sendHarnessSessionReport: report }));
/** Every context_search the session tool runs: whom it was made for, and what it was asked. */
const searches = vi.hoisted(
  (): Array<{ agentId: string; sessionKey?: string; options?: unknown; params: Record<string, unknown> }> => [],
);
vi.mock("../search/context-search.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../search/context-search.js")>();
  return {
    ...actual,
    createContextSearchTool: (...made: Parameters<typeof actual.createContextSearchTool>) => {
      const [agentId, , sessionKey, options] = made;
      return {
        ...actual.createContextSearchTool(...made),
        execute: async (_id: string, params: Record<string, unknown>) => {
          searches.push({ agentId, sessionKey, options, params });
          return "context_search: one pointer";
        },
      };
    },
  };
});
vi.mock("./harness-session/standing.js", () => ({
  readHarnessSessionStanding: vi.fn(() => ({ ok: true, displayName: "agent:claude:acp:route" })),
}));

const SESSION = "agent:claude:acp:route";
const STARTER = "agent:main:main";

let directory = "";
let server: http.Server;
let origin = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    void mcpHttpHandler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetMcpRateLimitsForTests();
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "mcp-route-session-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  resetMcpRateLimitsForTests();
  resetHarnessSessionCredentialsForTests();
  dispatch.mockReset();
  report.mockClear();
  searches.length = 0;
});

afterEach(() => {
  resetHarnessSessionCredentialsForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function sessionToken(): string {
  ensureHarnessSessionCredential({ sessionKey: SESSION, starterSessionKey: STARTER, agent: "claude", url: origin });
  return readHarnessSessionMcpAccess(SESSION)?.token ?? "";
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: "harness-session-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

function mintFor(sessionKey: string, starterSessionKey = STARTER): string {
  ensureHarnessSessionCredential({ sessionKey, starterSessionKey, agent: "claude", url: origin });
  return readHarnessSessionMcpAccess(sessionKey)?.token ?? "";
}

/** One `initialize` POST, through node:http so a case can set any header, `Host` included. */
async function initialize(token: string, headers: Record<string, string> = {}): Promise<number> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
  });
  const { port } = new URL(origin);
  return await new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(port),
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "content-length": Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("a harness session's credential on /mcp", () => {
  it("sees manager_respond, journal, lock, teammate_send, context_search and mcp_servers and nothing else, and is told what they are for", async () => {
    const client = await connect(sessionToken());
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual([
      "manager_respond",
      "journal",
      "lock",
      "teammate_send",
      "context_search",
      "mcp_servers",
    ]);
    // Its own MCP servers: what to do, a name, a server and a reason, and never an agent to act for.
    expect(Object.keys(tools[5]?.inputSchema.properties ?? {}).toSorted()).toEqual([
      "action",
      "name",
      "reason",
      "server",
    ]);
    // The search's arguments are the agent tool's own, without the defaults actions, public chats or attach.
    const searchProperties = (tools[4]?.inputSchema.properties ?? {}) as Record<string, { enum?: unknown }>;
    expect(Object.keys(searchProperties)).toEqual(
      expect.arrayContaining(["brief", "query", "keywords", "sources", "raw", "source", "path", "lines"]),
    );
    expect(searchProperties.action?.enum).toEqual(["read"]);
    for (const leftOut of ["attach", "sourceIds", "publicChats"]) {
      expect(Object.keys(searchProperties)).not.toContain(leftOut);
    }
    expect(Object.keys(tools[0]?.inputSchema.properties ?? {}).toSorted()).toEqual(["id", "message"]);
    // The journal's arguments are the agent tool's own; the lock's leave out the operator's break and on_expire.
    expect(Object.keys(tools[1]?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(["action", "status", "kind", "scale", "urgency", "note", "files", "scope", "division"]),
    );
    const lockProperties = (tools[2]?.inputSchema.properties ?? {}) as Record<string, { enum?: unknown }>;
    expect(lockProperties.action?.enum).toEqual(["claim", "wait", "release", "status"]);
    expect(Object.keys(lockProperties)).not.toContain("on_expire");
    // The message to another session names its target by key or by label, and takes no agent, no instance and no action.
    expect(Object.keys(tools[3]?.inputSchema.properties ?? {}).toSorted()).toEqual([
      "id",
      "label",
      "message",
      "replyTo",
      "sessionKey",
    ]);
    expect(client.getInstructions()).toBe(harnessSessionInstructions());
    await client.close();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("cannot call a key's tools", async () => {
    const client = await connect(sessionToken());
    const result = await client.callTool({ name: "chat_send", arguments: { chat: STARTER, message: "hi" } });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("chat_send not found");
    await client.close();
    expect(dispatch).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("sends to the starter it was bound to, whatever the call names", async () => {
    const client = await connect(sessionToken());
    const result = await client.callTool({
      name: "manager_respond",
      arguments: { message: "done", chat: "agent:main:aa:elsewhere" },
    });

    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[0]).toMatchObject({
      speaker: { speakerKey: SESSION, starterSessionKey: STARTER },
      message: "done",
    });
    await client.close();
  });

  // Frank, D-4c33c7141a18: a harness searches what its agent can search; its agent is the harness agent itself
  // (harness agents plan, part 5), in its own session, whoever started it.
  it("runs context_search as its own harness agent, in its own session", async () => {
    const starter = "agent:coder:main";
    const session = "agent:claude:acp:search";
    const client = await connect(mintFor(session, starter));
    const result = await client.callTool({
      name: "context_search",
      arguments: { query: "where the seat key is checked" },
    });

    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(searches).toHaveLength(1);
    expect(searches[0]).toMatchObject({ agentId: "claude", sessionKey: session, options: { senderIsOwner: false } });
    expect(searches[0]?.params.attach).toEqual([]);
    await client.close();
  });

  it("refuses manager_respond plainly for a chat nobody started, and reports nothing", async () => {
    const opened = "agent:claude:acp:opened";
    ensureHarnessSessionCredential({ sessionKey: opened, agent: "claude", url: origin });
    const client = await connect(readHarnessSessionMcpAccess(opened)?.token ?? "");
    const result = await client.callTool({ name: "manager_respond", arguments: { message: "Done." } });
    await client.close();

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Nobody started this session");
    expect(report).not.toHaveBeenCalled();
  });

  it("is never shown to a harness key, whatever its scopes", async () => {
    const { token } = createApiKey({
      id: mintApiKeyId(),
      name: "Claude Code (laptop)",
      scopes: ["mcp.read", "mcp.chat", "mcp.decide", "mcp.notify", "mcp.memory", "mcp.owner"],
      contactId: "contact_laptop",
    });
    const client = await connect(token);
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).not.toContain("manager_respond");
    await client.close();
  });

  it("is refused once revoked, without counting as a guess against the address", async () => {
    const token = sessionToken(); // secret-scan-ok: a test credential
    revokeHarnessSessionCredential(SESSION);

    for (let attempt = 0; attempt <= MCP_BUDGET.failedAuthPerAddress + 2; attempt += 1) {
      expect(await initialize(token)).toBe(401);
    }
  });

  // Kimi Code and OpenCode send it as an HTTP server's header, Pi from its own MCP config: the same `Bearer` header,
  // the same door, refused the moment the session ends.
  it.each(["kimi", "opencode", "pi"])(
    "takes a %s session's credential in the header Arc gives it, and refuses it once the session ended",
    async (agent) => {
      const sessionKey = `agent:${agent}:acp:route`;
      ensureHarnessSessionCredential({ sessionKey, starterSessionKey: STARTER, agent, url: origin });
      const token = readHarnessSessionMcpAccess(sessionKey)?.token ?? ""; // secret-scan-ok: a test credential
      const client = await connect(token);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("manager_respond");
      await client.close();
      revokeHarnessSessionCredential(sessionKey);
      expect(await initialize(token)).toBe(401);
    },
  );

  it("counts a session token nobody minted as a failed authentication, and never holds a live one back", async () => {
    const live = sessionToken(); // secret-scan-ok: a test credential
    for (let attempt = 0; attempt < MCP_BUDGET.failedAuthPerAddress; attempt += 1) {
      expect(await initialize("eh_not-one-this-process-minted")).toBe(401);
    }
    expect(await initialize("eh_not-one-this-process-minted")).toBe(429);
    expect(await initialize(live)).toBe(200);
  });

  it("answers an unknown session token with the same 401 as an unknown key", async () => {
    const statuses = [await initialize("eh_unknown"), await initialize("ek_unknown")];
    expect(statuses).toEqual([401, 401]);
  });

  it.each([
    ["a proxy names a client", { "x-forwarded-for": "203.0.113.7" }],
    ["a proxy names the scheme", { "x-forwarded-proto": "https" }],
    ["the standard forwarding header", { forwarded: "for=203.0.113.7" }],
    ["the host is not this machine", { host: "player-one.example.com" }],
    ["a proxy names itself", { via: "1.1 nginx" }],
    ["a CDN names the client", { "cf-connecting-ip": "203.0.113.7" }],
  ])("is refused, live as it is, when %s", async (_label, headers) => {
    const token = sessionToken(); // secret-scan-ok: a test credential

    expect(await initialize(token, headers)).toBe(401);
    expect(await initialize(token)).toBe(200);
  });

  it("never locks a key out, however many session tokens nobody minted are tried", async () => {
    for (let attempt = 0; attempt <= MCP_BUDGET.failedAuthPerAddress; attempt += 1) {
      await initialize("eh_not-one-this-process-minted");
    }
    const { token } = createApiKey({
      id: mintApiKeyId(),
      name: "Claude Code (laptop)",
      scopes: ["mcp.read"],
      contactId: "contact_laptop",
    });

    expect(await initialize(token)).toBe(200);
  });

  it("shares one manager_respond budget among every session one starter runs", async () => {
    const sessions = ["agent:claude:acp:a", "agent:claude:acp:b", "agent:claude:acp:c"];
    const clients = await Promise.all(sessions.map(async (session) => await connect(mintFor(session))));
    const results: boolean[] = [];
    for (let call = 0; call < MCP_BUDGET.managerRespondPerStarter; call += 1) {
      const client = clients[call % 2];
      results.push(
        (await client?.callTool({ name: "manager_respond", arguments: { message: `report ${call}` } }))?.isError ===
          true,
      );
    }

    expect(results.every((refused) => !refused)).toBe(true);
    await expect(
      clients[2]?.callTool({ name: "manager_respond", arguments: { message: "one too many" } }),
    ).rejects.toThrow(`called manager_respond more than ${MCP_BUDGET.managerRespondPerStarter} times in a minute`);
    await Promise.all(clients.map(async (client) => await client.close()));
  });
});
