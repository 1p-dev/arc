import { mkdtempSync, rmSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiKeyScope } from "../canon/api-key-scopes.js";
import type { ApiKeyCaller } from "../gateway/api-key-caller.js";
import { createApiKey, listApiKeys, mintApiKeyId, revokeApiKey } from "../gateway/api-keys-store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { MCP_BUDGET } from "./budget.js";
import { toolsForScopes } from "./caller.js";
import { readHarnessSkill } from "./harness-skill.js";
import { handleMcpHttpRequest, mcpHttpHandler, mcpRequestOrigin } from "./http-route.js";
import { mcpServerInstructions } from "./instructions.js";
import { resetMcpRateLimitsForTests } from "./request-budget.js";
import { MCP_TOOLS } from "./tools/index.js";

/**
 * `/mcp` over real HTTP, driven by the real MCP client where a harness would
 * be (private-repo/1p/plans/easy-mcp/PLAN.md, "Endpoint" and "Errors"). Only the gateway
 * dispatch is doubled: what each RPC answers is its own tests' business, and
 * this file is about who gets in, what they see and what they may call.
 */

const dispatch = vi.hoisted(() =>
  vi.fn<(method: string, params: Record<string, unknown>, caller: ApiKeyCaller) => Promise<unknown>>(),
);

vi.mock("../gateway/server-plugins.js", () => ({ dispatchGatewayMethodAs: dispatch }));

// The harness contact's handle, which `setup` reads from the contacts
// directory; the directory itself is its own tests' business.
const contacts = vi.hoisted(() => ({ getContact: vi.fn((id: string) => ({ id, handle: "c-7kq2" })) }));
vi.mock("../flowdown/runtime/contacts.js", () => contacts);

// The real tools, plus one on another scope, so scope filtering is shown on
// tools of two scopes whichever lanes' tools have landed.
vi.mock("./tools/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tools/index.js")>();
  const { defineMcpTool } = await import("./tool-definition.js");
  const other = defineMcpTool({
    name: "test_chat_tool",
    description: "A stand-in for a tool on the mcp.chat scope.",
    scope: "mcp.chat",
    methods: ["test.chat"],
    inputSchema: {},
    async run() {
      return { text: "ok" };
    },
  });
  return { MCP_TOOLS: [...actual.MCP_TOOLS, other] };
});

let directory = "";
let server: http.Server;
let origin = "";
/** The handler the test server runs; a case may swap in one with a smaller body cap. */
let handler: (req: IncomingMessage, res: ServerResponse) => Promise<unknown> = mcpHttpHandler;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetMcpRateLimitsForTests();
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "mcp-route-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  resetMcpRateLimitsForTests();
  dispatch.mockReset();
  handler = mcpHttpHandler;
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function harnessKey(scopes: ApiKeyScope[], name = "Claude Code (laptop)") {
  return createApiKey({ id: mintApiKeyId(), name, scopes, contactId: `contact_${name.length}` });
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: "lane-1-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
});

async function post(body: string, headers: Record<string, string> = {}): Promise<Response> {
  return await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body,
  });
}

describe("who gets in", () => {
  it("answers a missing, unknown, revoked, expired, model-only and contactless key with one identical 401", async () => {
    const revoked = harnessKey(["mcp.read"]);
    revokeApiKey(revoked.record.id);
    const expired = createApiKey({
      name: "old",
      scopes: ["mcp.read"],
      contactId: "contact_x",
      expiresAt: Date.now() + 50,
    });
    const model = createApiKey({ name: "model key" });
    const contactless = harnessKey(["mcp.read"], "edited by hand");
    getPlayerOneDb().prepare("UPDATE api_keys SET contact_id = NULL WHERE id = ?").run(contactless.record.id);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const answers = [];
    const presented: Array<Record<string, string>> = [
      {},
      { authorization: "Bearer ek_not-a-key-anyone-made" },
      { authorization: "Basic abc" },
      { authorization: `Bearer ${revoked.token}` },
      { authorization: `Bearer ${expired.token}` },
      { authorization: `Bearer ${model.token}` },
      { authorization: `Bearer ${contactless.token}` },
    ];
    for (const headers of presented) {
      const response = await post(INITIALIZE, headers);
      answers.push({ status: response.status, body: await response.text() });
    }
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0].status).toBe(401);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("counts failed authentication per address, loopback included, and then answers 429", async () => {
    for (let attempt = 0; attempt < MCP_BUDGET.failedAuthPerAddress; attempt += 1) {
      expect((await post(INITIALIZE, { authorization: "Bearer ek_wrong" })).status).toBe(401);
    }
    const refused = await post(INITIALIZE, { authorization: "Bearer ek_wrong" });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("lets a harness key in, meters it, and tells the harness what Player One is", async () => {
    const { record, token } = harnessKey(["mcp.read"]);
    const client = await connect(token);
    expect(client.getInstructions()).toBe(mcpServerInstructions(readHarnessSkill().version));
    expect(client.getInstructions()).toContain(`The Player One skill is at version ${readHarnessSkill().version}.`);
    await client.close();
    const metered = listApiKeys().find((key) => key.id === record.id);
    expect(metered?.useCount).toBeGreaterThan(0);
    expect(metered?.lastUsedAt).not.toBeNull();
  });
});

describe("what a key sees and may call", () => {
  it("lists only the tools of the key's scopes", async () => {
    const reader = await connect(harnessKey(["mcp.read"]).token);
    const listed = (await reader.listTools()).tools.map((tool) => tool.name);
    expect(listed).toEqual(toolsForScopes(MCP_TOOLS, ["mcp.read"]).map((tool) => tool.name));
    expect(listed).toEqual(expect.arrayContaining(["agents_list", "chats_list", "chat_read", "decisions_list"]));
    await reader.close();

    expect(listed).not.toContain("test_chat_tool");
    const chatter = await connect(harnessKey(["mcp.chat"], "chat only").token);
    const chatTools = (await chatter.listTools()).tools.map((tool) => tool.name);
    expect(chatTools).toEqual(toolsForScopes(MCP_TOOLS, ["mcp.chat"]).map((tool) => tool.name));
    expect(chatTools).toContain("test_chat_tool");
    expect(chatTools).not.toContain("agents_list");
    // A tool outside the key's scopes is not registered for it: "not found".
    const outside = await chatter.callTool({ name: "agents_list", arguments: {} });
    expect(outside.isError).toBe(true);
    expect(JSON.stringify(outside.content)).toContain("agents_list not found");
    expect(dispatch).not.toHaveBeenCalled();
    await chatter.close();
  });

  it("calls a tool's RPCs as the key's own caller, with the read tools' methods and nothing else", async () => {
    const { record, token } = harnessKey(["mcp.read"]);
    dispatch.mockImplementation(async (method) =>
      method === "agents.list"
        ? { defaultId: "main", agents: [{ id: "main", name: "Player One" }] }
        : { profiles: [{ agentId: "main", role: "Chief of staff" }] },
    );
    const client = await connect(token);
    const result = await client.callTool({ name: "agents_list", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      agents: [{ id: "main", name: "Player One", role: "Chief of staff", default: true }],
    });
    await client.close();

    expect(dispatch.mock.calls.map(([method]) => method).toSorted()).toEqual(["agents.list", "agents.profiles"]);
    const caller = dispatch.mock.calls[0][2];
    expect(caller).toMatchObject({
      keyId: record.id,
      contactId: record.contactId,
      displayName: "Claude Code (laptop)",
      scopes: ["mcp.read"],
    });
    expect([...caller.allowedMethods].toSorted()).toEqual(
      [...new Set(toolsForScopes(MCP_TOOLS, ["mcp.read"]).flatMap((tool) => tool.methods))].toSorted(),
    );
    expect(caller.allowedMethods.has("chat.send")).toBe(false);
  });

  it("answers a gateway refusal as a tool error with a structured code", async () => {
    dispatch.mockRejectedValue(
      Object.assign(new Error("No session for agent:main:aa:gone"), { gatewayCode: "INVALID_REQUEST" }),
    );
    const client = await connect(harnessKey(["mcp.read"]).token);
    const result = await client.callTool({ name: "chat_read", arguments: { chat: "agent:main:aa:gone" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: "invalid_argument",
      message: "No session for agent:main:aa:gone",
    });
    await client.close();
  });

  it("refuses an undeclared parameter on /mcp without dispatching any gateway RPC", async () => {
    const client = await connect(harnessKey(["mcp.read"]).token);
    const result = await client.callTool({ name: "chat_read", arguments: { chats: "agent:main:aa:1" } });
    await client.close();

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "invalid_argument" });
    expect(JSON.stringify(result.content)).toContain("`chats` is not a parameter of chat_read; did you mean `chat`?");
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("the endpoint's other refusals", () => {
  it("answers GET and DELETE with 405 and says POST", async () => {
    const { token } = harnessKey(["mcp.read"]);
    for (const method of ["GET", "DELETE"]) {
      const presented: Array<Record<string, string>> = [{}, { authorization: `Bearer ${token}` }];
      for (const headers of presented) {
        const response = await fetch(`${origin}/mcp`, { method, headers });
        expect(response.status, method).toBe(405);
        expect(response.headers.get("allow")).toBe("POST");
      }
    }
  });

  it("answers a body declared over the cap with 413 before reading it", async () => {
    const { token } = harnessKey(["mcp.read"]);
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": String(MCP_BUDGET.maxBodyBytes + 1),
        },
      });
      request.on("response", (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on("error", reject);
      request.flushHeaders();
    });
    expect(status).toBe(413);
  });

  it("answers a body over the cap with 413 while reading it", async () => {
    handler = async (req, res) => await handleMcpHttpRequest(req, res, { maxBodyBytes: 256 });
    const { token } = harnessKey(["mcp.read"]);
    const within = await post(INITIALIZE, { authorization: `Bearer ${token}` });
    expect(within.status).toBe(200);
    const over = await post(JSON.stringify({ ...JSON.parse(INITIALIZE), padding: "x".repeat(512) }), {
      authorization: `Bearer ${token}`,
    });
    expect(over.status).toBe(413);
  });

  it("caps a key's requests per minute, whatever they carry", async () => {
    const { token } = harnessKey(["mcp.read"]);
    for (let request = 0; request < MCP_BUDGET.requestsPerKey; request += 1) {
      // Not even JSON: the budget is spent before the body is read.
      expect((await post("{", { authorization: `Bearer ${token}` })).status).toBe(400);
    }
    const refused = await post(INITIALIZE, { authorization: `Bearer ${token}` });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    // Another key is untouched.
    expect(
      (await post(INITIALIZE, { authorization: `Bearer ${harnessKey(["mcp.read"], "other").token}` })).status,
    ).toBe(200);
  });

  it("caps a spending tool tighter than the key's requests", async () => {
    const { token } = harnessKey(["mcp.read"]);
    const call = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "chat_send", arguments: {} },
    });
    const cap = MCP_BUDGET.toolCallsPerKey.chat_send;
    for (let request = 0; request < cap; request += 1) {
      expect((await post(call, { authorization: `Bearer ${token}` })).status).not.toBe(429);
    }
    const refused = await post(call, { authorization: `Bearer ${token}` });
    expect(refused.status).toBe(429);
    expect(await refused.text()).toContain("chat_send");
  });
});

describe("setup over the wire", () => {
  it("is listed for every key and answers with the address the harness reached, its handle and no secret", async () => {
    const { record, token } = harnessKey(["mcp.memory"], "memory only");
    const client = await connect(token);
    const listed = (await client.listTools()).tools.map((tool) => tool.name);
    expect(listed).toContain("setup");
    const result = await client.callTool({ name: "setup", arguments: {} });
    expect(result.isError).toBeFalsy();
    const answer = result.structuredContent as {
      you: { name: string; contact: string | null };
      instance: { url: string | null; mcpUrl: string | null };
      skill: { version: string; text: string };
    };
    expect(answer.instance).toMatchObject({ url: origin, mcpUrl: `${origin}/mcp` });
    expect(answer.you).toMatchObject({ name: "memory only", contact: "c-7kq2" });
    expect(contacts.getContact).toHaveBeenCalledWith(record.contactId);
    expect(answer.skill.version).toBe(readHarnessSkill().version);
    expect(JSON.stringify(result)).not.toContain(token);
    // Setup reaches no gateway method.
    expect(dispatch).not.toHaveBeenCalled();
    await client.close();
  });
});

describe("the origin a harness reached", () => {
  const request = (headers: Record<string, string>, remoteAddress = "203.0.113.9", encrypted = false) =>
    ({ headers, url: "/mcp", socket: { remoteAddress, encrypted } }) as unknown as IncomingMessage;

  it("comes from the Host header, plain HTTP for a private or loopback host and HTTPS for a name", () => {
    expect(mcpRequestOrigin(request({ host: "127.0.0.1:18789" }), [])).toBe("http://127.0.0.1:18789");
    expect(mcpRequestOrigin(request({ host: "192.168.1.20:18789" }), [])).toBe("http://192.168.1.20:18789");
    expect(mcpRequestOrigin(request({ host: "player-one.example.test" }), [])).toBe("https://player-one.example.test");
    expect(mcpRequestOrigin(request({ host: "localhost:5173" }, "127.0.0.1", true), [])).toBe("https://localhost:5173");
  });

  it("believes forwarded headers only from a trusted proxy", () => {
    const forwarded = {
      host: "10.0.0.7:18789",
      "x-forwarded-host": "player-one.example.test",
      "x-forwarded-proto": "https",
    };
    expect(mcpRequestOrigin(request(forwarded, "10.0.0.2"), ["10.0.0.0/24"])).toBe("https://player-one.example.test");
    expect(mcpRequestOrigin(request(forwarded, "198.51.100.4"), ["10.0.0.0/24"])).toBe("http://10.0.0.7:18789");
    expect(mcpRequestOrigin(request(forwarded, "10.0.0.2"), [])).toBe("http://10.0.0.7:18789");
  });

  it("is null when the request names no host", () => {
    expect(mcpRequestOrigin(request({}), [])).toBeNull();
  });
});
