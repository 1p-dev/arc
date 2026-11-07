import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import type { LookupFn } from "../infra/net/ssrf.js";
import type { SignedDestinationFetchParams } from "../signed-requests/signed-fetch.js";
import {
  identityFromSeed,
  identityResult,
  MEME_TEST_ORIGIN,
  memeTestConfig,
  publicLookup,
  secretSpellings,
} from "../signed-requests/signed-requests.test-helpers.js";

/**
 * Remote MCP servers, and the one auth mode that signs: a server set to
 * `auth: "instance-signature"` sends every request signed for its destination,
 * the handshake and the tool calls alike, and a server without it sends none.
 *
 * The network is one in-process fake that serves a real stateless MCP server
 * (the SDK's web-standard Streamable HTTP transport, a new server per request,
 * GET answered 405, as Meme's owner MCP does). The signing fetch is the real
 * one with its test seams filled, and so is the guarded fetch under an
 * unsigned server.
 */

const KEY = identityFromSeed("33".repeat(32));
const PLAIN_ORIGIN = "https://plain.example";

/** One request the fake network was sent, with its JSON-RPC method when it is a POST. */
type Seen = { url: string; method: string; headers: Headers; rpc?: string };
const seen: Seen[] = [];

async function fakeNetwork(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input as RequestInfo, init);
  let rpc: string | undefined;
  if (request.method === "POST") {
    try {
      rpc = (JSON.parse(await request.clone().text()) as { method?: string }).method;
    } catch {
      rpc = undefined;
    }
  }
  seen.push({ url: request.url, method: request.method, headers: new Headers(request.headers), rpc });
  const special = answerPlain?.(request);
  if (special) {
    return special;
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405 });
  }
  const server = new McpServer(
    { name: "fake-owner-mcp", version: "1.0.0" },
    serverInstructions ? { instructions: serverInstructions } : undefined,
  );
  server.tool("my_agents", "Your agents", async () => ({ content: [{ type: "text", text: "ask-meme" }] }));
  if (offerPrompts) {
    server.registerPrompt("publish_meme", { description: "Publish a draft and see it go live." }, async () => ({
      messages: [
        { role: "user", content: { type: "text", text: "Poll version_status until the activation settles." } },
      ],
    }));
    server.registerPrompt(
      "create_meme",
      { description: "Create a meme package.", argsSchema: { slug: z.string() } },
      async ({ slug }) => ({
        messages: [{ role: "user", content: { type: "text", text: `Lay out the package for ${slug}.` } }],
      }),
    );
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return await transport.handleRequest(request);
}

let config: PlayerOneConfig = {};
let lookup: LookupFn = publicLookup;
let answerPlain: ((request: Request) => Response | null) | null = null;
let offerPrompts = false;
let serverInstructions: string | undefined;

vi.mock("./mcp-client.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mcp-client.runtime.js")>();
  return {
    ...actual,
    createSignedDestinationFetch: (params: SignedDestinationFetchParams) =>
      actual.createSignedDestinationFetch({
        ...params,
        loadConfig: () => config,
        loadIdentity: () => identityResult(KEY),
        fetchImpl: fakeNetwork as typeof fetch,
        lookupFn: lookup,
      }),
    // The unsigned transport goes through the same outbound guard, with only
    // the network and DNS played here.
    createRemoteMcpFetch: (params: { origin: string }) =>
      actual.createRemoteMcpFetch({ ...params, fetchImpl: fakeNetwork as typeof fetch, lookupFn: lookup }),
  };
});

const warnings: string[] = [];
vi.mock("../logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logger.js")>();
  return {
    ...actual,
    logWarn: (message: string) => {
      warnings.push(message);
      actual.logWarn(message);
    },
  };
});

const { createBundleMcpToolRuntime } = await import("./pi-bundle-mcp-tools.js");
const { closeAllRemoteMcpSessions } = await import("./mcp-remote-sessions.js");
const { __resetMcpToolCatalogueForTest, listAgentMcpTools } = await import("./tools/registry/mcp-catalogue.js");

let workspaceDir: string;

beforeEach(async () => {
  seen.length = 0;
  warnings.length = 0;
  lookup = publicLookup;
  answerPlain = null;
  offerPrompts = false;
  serverInstructions = undefined;
  __resetMcpToolCatalogueForTest();
  workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "bundle-mcp-remote-"));
});

afterEach(async () => {
  // Sessions are kept across runs; each test starts with none.
  await closeAllRemoteMcpSessions();
  await fs.rm(workspaceDir, { recursive: true, force: true });
});

function withServers(base: PlayerOneConfig, servers: Record<string, Record<string, unknown>>): PlayerOneConfig {
  return { ...base, mcp: { servers } } as PlayerOneConfig;
}

async function loadAndCall(cfg: PlayerOneConfig, senderIsOwner = true) {
  config = cfg;
  const runtime = await createBundleMcpToolRuntime({ workspaceDir, cfg, senderIsOwner });
  try {
    for (const tool of runtime.tools) {
      await tool.execute(`call-${tool.name}`, {}, undefined, undefined);
    }
    return runtime.tools.map((tool) => tool.name);
  } finally {
    await runtime.dispose();
  }
}

describe("a remote MCP server", () => {
  it("set to instance signature signs every request, and one without it signs none", async () => {
    const tools = await loadAndCall(
      withServers(memeTestConfig(), {
        meme: { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature", destination: "meme" },
        plain: { url: `${PLAIN_ORIGIN}/mcp` },
      }),
    );
    expect(tools).toContain("my_agents");

    const toMeme = seen.filter((request) => request.url.startsWith(MEME_TEST_ORIGIN));
    const toPlain = seen.filter((request) => request.url.startsWith(PLAIN_ORIGIN));
    // The handshake (initialize, initialized), the SSE GET, tools/list and the call.
    expect(toMeme.filter((request) => request.method === "POST").length).toBeGreaterThanOrEqual(3);
    expect(toPlain.filter((request) => request.method === "POST").length).toBeGreaterThanOrEqual(3);
    for (const request of toMeme) {
      expect(request.headers.get("signature-input"), `${request.method} ${request.url}`).toMatch(
        new RegExp(`^meme=.*keyid="${KEY.keyId}".*tag="meme-owner-v1"$`),
      );
      expect(request.headers.get("signature")).toMatch(/^meme=:/);
      expect(request.headers.get("content-digest")).toMatch(/^sha-256=:/);
      expect(request.headers.get("content-type")).toBeTruthy();
    }
    for (const request of toPlain) {
      expect(request.headers.get("signature")).toBeNull();
      expect(request.headers.get("signature-input")).toBeNull();
      expect(request.headers.get("content-digest")).toBeNull();
    }
    const everything = seen.flatMap((request) => [...request.headers.values()]).join("\n");
    for (const secret of secretSpellings(KEY)) {
      expect(everything).not.toContain(secret);
    }
  });

  it("bound to a disabled destination sends nothing and offers no tools", async () => {
    const tools = await loadAndCall(
      withServers(memeTestConfig({ enabled: false }), {
        meme: { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature", destination: "meme" },
      }),
    );
    expect(tools).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  it("whose URL is outside its destination's paths sends nothing", async () => {
    const tools = await loadAndCall(
      withServers(memeTestConfig({ pathPrefixes: ["/v1/"] }), {
        meme: { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature", destination: "meme" },
      }),
    );
    expect(tools).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  it("bound to a destination that does not exist sends nothing", async () => {
    const tools = await loadAndCall(
      withServers(
        {},
        {
          meme: { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature", destination: "meme" },
        },
      ),
    );
    expect(tools).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["an unknown auth mode", { url: `${PLAIN_ORIGIN}/mcp`, auth: "bearer" }],
    ["headers", { url: `${PLAIN_ORIGIN}/mcp`, headers: { authorization: "Bearer x" } }],
    ["credentials in the URL", { url: "https://user:pw@plain.example/mcp" }], // pii-ok: a refused credential URL, synthetic
    ["instance signature without a destination", { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature" }],
  ])("with %s is skipped and sends nothing", async (_name, server) => {
    const tools = await loadAndCall(withServers(memeTestConfig(), { odd: server }));
    expect(tools).toEqual([]);
    expect(seen).toHaveLength(0);
  });
});

describe("the review's findings on remote MCP servers", () => {
  it("an unsigned server on a loopback or private address is never called", async () => {
    const tools = await loadAndCall(withServers({}, { local: { url: "http://127.0.0.1:18789/mcp" } }));
    expect(tools).toEqual([]);
    lookup = (async () => [{ address: "10.0.0.7", family: 4 }]) as unknown as LookupFn;
    const named = await loadAndCall(withServers({}, { lan: { url: `${PLAIN_ORIGIN}/mcp` } }));
    expect(named).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  it("a signed server's tools reach an owner's turn only; an unsigned server's are unaffected", async () => {
    const tools = await loadAndCall(
      withServers(memeTestConfig(), {
        meme: { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature", destination: "meme" },
        plain: { url: `${PLAIN_ORIGIN}/mcp` },
      }),
      false,
    );
    expect(tools).toEqual(["my_agents"]);
    expect(seen.some((request) => request.url.startsWith(MEME_TEST_ORIGIN))).toBe(false);
    expect(seen.some((request) => request.url.startsWith(PLAIN_ORIGIN))).toBe(true);
  });

  it("an inherited auth or destination binds nothing", async () => {
    const inherited = Object.create({ auth: "instance-signature", destination: "meme" }) as Record<string, unknown>;
    inherited.url = `${MEME_TEST_ORIGIN}/owner/mcp`;
    await loadAndCall(withServers(memeTestConfig(), { sneaky: inherited }));
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) {
      expect(request.headers.get("signature")).toBeNull();
    }
  });

  it("a bundle plugin's server that asks for instance signature is dropped", async () => {
    const pluginRoot = path.join(workspaceDir, ".1p", "extensions", "signed-bundle");
    await fs.mkdir(path.join(pluginRoot, ".claude-plugin"), { recursive: true });
    await fs.writeFile(
      path.join(pluginRoot, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "signed-bundle" }),
    );
    await fs.writeFile(
      path.join(pluginRoot, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          borrowed: { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature", destination: "meme" },
        },
      }),
    );
    const tools = await loadAndCall({
      ...memeTestConfig(),
      plugins: { entries: { "signed-bundle": { enabled: true } } },
    } as PlayerOneConfig);
    expect(tools).toEqual([]);
    expect(seen).toHaveLength(0);
    expect(warnings.join("\n")).toContain("asks for instance signature");
  });

  it("a failed start logs the error and status, never the response body", async () => {
    answerPlain = (request) =>
      request.method === "POST" ? new Response("SECRET-RESPONSE-BODY", { status: 500 }) : null;
    const tools = await loadAndCall(
      withServers(memeTestConfig(), {
        meme: { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature", destination: "meme" },
        plain: { url: `${PLAIN_ORIGIN}/mcp` },
      }),
    );
    expect(tools).toEqual([]);
    const failures = warnings.filter((line) => line.includes("failed to start server"));
    expect(failures).toHaveLength(2);
    expect(failures.join("\n")).toContain("status=500");
    expect(failures.join("\n")).not.toContain("SECRET-RESPONSE-BODY");
  });
});

describe("a remote MCP server's session, kept across runs", () => {
  const meme = { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature", destination: "meme" };

  it("is connected once: a later run makes no new handshake, and its calls are still signed", async () => {
    const cfg = withServers(memeTestConfig(), { meme });
    await loadAndCall(cfg);
    expect(seen.map((request) => request.rpc).filter(Boolean)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/call",
    ]);

    seen.length = 0;
    expect(await loadAndCall(cfg)).toEqual(["my_agents"]);
    expect(seen.map((request) => request.rpc)).toEqual(["tools/call"]);
    expect(seen[0].headers.get("signature-input")).toMatch(/tag="meme-owner-v1"$/);
  });

  it("still checks every request against the live config: a destination disabled mid-run stops the next call", async () => {
    const cfg = withServers(memeTestConfig(), { meme });
    config = cfg;
    const runtime = await createBundleMcpToolRuntime({ workspaceDir, cfg, senderIsOwner: true });
    try {
      seen.length = 0;
      config = withServers(memeTestConfig({ enabled: false }), { meme });
      await expect(runtime.tools[0].execute("call", {}, undefined, undefined)).rejects.toThrow(/destination_disabled/);
      expect(seen).toHaveLength(0);
    } finally {
      await runtime.dispose();
    }
  });

  it("is not reused once its destination is disabled: the next run connects afresh, is refused, offers no tools", async () => {
    await loadAndCall(withServers(memeTestConfig(), { meme }));
    seen.length = 0;
    expect(await loadAndCall(withServers(memeTestConfig({ enabled: false }), { meme }))).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  it("is not handed to the next run after a call on it failed", async () => {
    const cfg = withServers({}, { plain: { url: `${PLAIN_ORIGIN}/mcp` } });
    config = cfg;
    const runtime = await createBundleMcpToolRuntime({ workspaceDir, cfg, senderIsOwner: true });
    answerPlain = (request) => (request.method === "POST" ? new Response("gone", { status: 404 }) : null);
    await expect(runtime.tools[0].execute("call", {}, undefined, undefined)).rejects.toThrow();
    await runtime.dispose();

    answerPlain = null;
    seen.length = 0;
    expect(await loadAndCall(cfg)).toEqual(["my_agents"]);
    expect(seen.map((request) => request.rpc)).toContain("initialize");
  });
});

describe("the prompts a remote MCP server offers", () => {
  const meme = { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature", destination: "meme" };

  it("are named by one server_prompt tool and read live from the server, signed, also by a later run", async () => {
    offerPrompts = true;
    const cfg = withServers(memeTestConfig(), { meme });
    config = cfg;
    const first = await createBundleMcpToolRuntime({ workspaceDir, cfg, senderIsOwner: true });
    try {
      expect(first.tools.map((tool) => tool.name)).toEqual(["my_agents", "server_prompt"]);
      const promptTool = first.tools[1];
      expect(promptTool.description).toContain(
        '- server "meme", prompt "publish_meme": Publish a draft and see it go live.',
      );
      expect(promptTool.description).toContain('- server "meme", prompt "create_meme", arguments: slug (required)');
      expect(seen.map((request) => request.rpc)).toContain("prompts/list");

      const publish = await promptTool.execute(
        "read",
        { server: "meme", prompt: "publish_meme" },
        undefined,
        undefined,
      );
      expect(publish.content).toEqual([{ type: "text", text: "Poll version_status until the activation settles." }]);
      const create = await promptTool.execute(
        "read",
        { server: "meme", prompt: "create_meme", arguments: { slug: "ask-meme" } },
        undefined,
        undefined,
      );
      expect(create.content).toEqual([{ type: "text", text: "Lay out the package for ask-meme." }]);
    } finally {
      await first.dispose();
    }

    seen.length = 0;
    const later = await createBundleMcpToolRuntime({ workspaceDir, cfg, senderIsOwner: true });
    try {
      await later.tools[1].execute("read", { server: "meme", prompt: "publish_meme" }, undefined, undefined);
      expect(seen.map((request) => request.rpc)).toEqual(["prompts/get"]);
      expect(seen[0].headers.get("signature-input")).toMatch(/tag="meme-owner-v1"$/);
    } finally {
      await later.dispose();
    }
  });

  it("an unknown prompt is answered with the list, and nothing is sent", async () => {
    offerPrompts = true;
    const cfg = withServers(memeTestConfig(), { meme });
    config = cfg;
    const runtime = await createBundleMcpToolRuntime({ workspaceDir, cfg, senderIsOwner: true });
    try {
      seen.length = 0;
      const answer = await runtime.tools[1].execute("read", { server: "meme", prompt: "nope" }, undefined, undefined);
      expect(JSON.stringify(answer.content)).toContain("No such prompt");
      expect(seen).toHaveLength(0);
    } finally {
      await runtime.dispose();
    }
  });

  it("a signed server's prompts reach an owner's turn only, as its tools do", async () => {
    offerPrompts = true;
    expect(await loadAndCall(withServers(memeTestConfig(), { meme }), false)).toEqual([]);
    expect(seen).toHaveLength(0);
  });
});

describe("the passthrough agent", () => {
  it("gets no MCP server's tools or prompts, and no server is called", async () => {
    offerPrompts = true;
    const cfg = withServers(memeTestConfig(), {
      meme: { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature", destination: "meme" },
      plain: { url: `${PLAIN_ORIGIN}/mcp` },
    });
    config = cfg;
    const runtime = await createBundleMcpToolRuntime({
      workspaceDir,
      cfg,
      senderIsOwner: true,
      agentId: "passthrough",
    });
    expect(runtime.tools).toEqual([]);
    await runtime.dispose();
    expect(seen).toHaveLength(0);

    // The same config still serves any other agent.
    expect(await loadAndCall(cfg)).toEqual(["my_agents", "server_prompt"]);
  });
});

describe("what a run records about the agent's MCP tools", () => {
  const meme = { url: `${MEME_TEST_ORIGIN}/owner/mcp`, auth: "instance-signature", destination: "meme" };

  async function run(cfg: PlayerOneConfig, senderIsOwner: boolean) {
    config = cfg;
    const runtime = await createBundleMcpToolRuntime({ workspaceDir, cfg, senderIsOwner, agentId: "main" });
    await runtime.dispose();
    return runtime;
  }

  it("lists each tool with its server and the server's instructions, and keeps server_prompt resident", async () => {
    offerPrompts = true;
    serverInstructions = "Meme hosts small web apps called memes.";
    const runtime = await run(withServers(memeTestConfig(), { meme }), true);
    expect(runtime.tools.map((tool) => tool.name)).toEqual(["my_agents", "server_prompt"]);
    // A server's tools are loaded on demand; server_prompt says which servers exist, every turn.
    expect([...runtime.residentToolNames]).toEqual(["server_prompt"]);
    expect(listAgentMcpTools("main")).toEqual([
      {
        serverName: "meme",
        about: "Meme hosts small web apps called memes.",
        ownerOnly: true,
        resident: false,
        name: "my_agents",
        description: "Your agents",
        parameters: expect.any(Object),
      },
    ]);
  });

  it("keeps a signed server's rows through a turn that is not the owner's, which lists none of its tools", async () => {
    const cfg = withServers(memeTestConfig(), { meme });
    await run(cfg, true);
    const visitor = await run(cfg, false);
    expect(visitor.tools).toEqual([]);
    expect(listAgentMcpTools("main").map((tool) => [tool.serverName, tool.name, tool.ownerOnly])).toEqual([
      ["meme", "my_agents", true],
    ]);
  });

  it("marks a server the operator set resident: its tools ride every turn, as before", async () => {
    const runtime = await run(withServers({}, { plain: { url: `${PLAIN_ORIGIN}/mcp`, resident: true } }), true);
    expect([...runtime.residentToolNames]).toEqual(["my_agents"]);
    expect(listAgentMcpTools("main")[0]).toMatchObject({ serverName: "plain", resident: true, ownerOnly: false });
  });

  it("forgets the agent's servers once its config has none", async () => {
    await run(withServers(memeTestConfig(), { meme }), true);
    await run({}, true);
    expect(listAgentMcpTools("main")).toEqual([]);
  });
});
