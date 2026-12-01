import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { HARNESS_ARC_MCP_RELAY_ENV } from "../../canon/harnesses/index.js";
import {
  ARC_MCP_ATTACHED_NOTIFICATION,
  ARC_MCP_BRIDGE_SCRIPT,
  ARC_MCP_SERVER_NAME,
  arcMcpBridgeServer,
} from "./arc-mcp-bridge-script.js";

/**
 * Arc's MCP bridge (`arc-mcp-bridge-script.ts`), run as the harness runs it, `node --input-type=module -e <script>`,
 * against a stand-in relay socket: the greeting first, then each line relayed both ways. Nothing in it is a secret, and
 * it reaches nothing but the socket its environment names.
 */

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

type Relay = { socketPath: string; seen: Array<Record<string, unknown>> };

/**
 * A stand-in relay: greets each connection with `greeting` after `delayMs`, records every line, and answers each request
 * by echoing its method, except `hang_up`, which ends the connection unanswered.
 */
async function standInRelay(greeting: unknown = {}, delayMs = 0): Promise<Relay> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "p1mcp-bridge-test-"));
  const socketPath = path.join(dir, "s");
  const seen: Array<Record<string, unknown>> = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    setTimeout(() => socket.write(`${JSON.stringify(greeting)}\n`), delayMs);
    createInterface({ input: socket }).on("line", (line) => {
      const message = JSON.parse(line) as Record<string, unknown>;
      seen.push(message);
      if (message.method === "hang_up") {
        socket.destroy();
        return;
      }
      if ("id" in message) {
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { echoed: message.method } })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { socketPath, seen };
}

/** Runs the bridge as its entry says, sends `requests` one at a time as an MCP client does, and answers what it wrote. */
async function runBridge(
  env: Record<string, string>,
  requests: unknown[],
): Promise<{ code: number | null; answers: Array<Record<string, unknown>>; elapsedMs: number[] }> {
  const server = arcMcpBridgeServer({ relayPath: env[HARNESS_ARC_MCP_RELAY_ENV] ?? "", onComputer: false });
  const childEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, ...env };
  if (!env[HARNESS_ARC_MCP_RELAY_ENV]) {
    delete childEnv[HARNESS_ARC_MCP_RELAY_ENV];
  }
  const child = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "pipe"], env: childEnv });
  // Heard from the start: a bridge that ends at once has closed before anything is written to it.
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  child.stdin.on("error", () => {});
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  const elapsedMs: number[] = [];
  for (const request of requests) {
    const before = stdout.split("\n").filter(Boolean).length;
    const started = Date.now();
    child.stdin.write(`${typeof request === "string" ? request : JSON.stringify(request)}\n`);
    if (request && typeof request === "object" && "id" in request) {
      for (let wait = 0; wait < 150 && stdout.split("\n").filter(Boolean).length === before; wait += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      elapsedMs.push(Date.now() - started);
    }
  }
  child.stdin.end();
  const code = await closed;
  return {
    code,
    elapsedMs,
    answers: stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

const CATALOGUE = {
  protocolVersion: "2025-06-18",
  capabilities: { tools: {} },
  serverInfo: { name: "player-one", version: "1" },
  instructions: "Report to your manager.",
  tools: [{ name: "context_search", inputSchema: { type: "object" } }],
};

describe("Arc's MCP bridge", () => {
  it("relays each request to the relay socket and each answer back, as its own line", async () => {
    const relay = await standInRelay();
    const { answers, code } = await runBridge({ [HARNESS_ARC_MCP_RELAY_ENV]: relay.socketPath }, [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "context_search", arguments: {} } },
      { jsonrpc: "2.0", id: "two", method: "resources/list" },
    ]);
    expect(code).toBe(0);
    expect(answers).toEqual([
      { jsonrpc: "2.0", id: 1, result: { echoed: "tools/call" } },
      { jsonrpc: "2.0", id: "two", result: { echoed: "resources/list" } },
    ]);
    expect(relay.seen.map((message) => message.method)).toEqual(["tools/call", "resources/list"]);
  });

  it("answers initialize and the first listing from the greeting at once, and relays every later one", async () => {
    const relay = await standInRelay(CATALOGUE);
    const { answers } = await runBridge({ [HARNESS_ARC_MCP_RELAY_ENV]: relay.socketPath }, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
    ]);
    expect(answers[0]).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "player-one", version: "1" },
        instructions: "Report to your manager.",
      },
    });
    expect(answers[1]).toEqual({ jsonrpc: "2.0", id: 2, result: { tools: CATALOGUE.tools } });
    expect(answers[2]).toEqual({ jsonrpc: "2.0", id: 3, result: { echoed: "tools/list" } });
    // The relay saw neither the opening nor the first listing, and no `notifications/initialized`: the server is
    // stateless; it only received the attach notice when the first listing was served from the catalogue.
    expect(relay.seen.map((message) => message.method)).toEqual([ARC_MCP_ATTACHED_NOTIFICATION, "tools/list"]);
  });

  it("answers server/discover and the first listing from the greeting at once, without reaching the relay", async () => {
    const relay = await standInRelay(CATALOGUE);
    const meta = {
      "io.modelcontextprotocol/clientInfo": { name: "antigravity-client", version: "v1.0.0" },
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    };
    const { answers } = await runBridge({ [HARNESS_ARC_MCP_RELAY_ENV]: relay.socketPath }, [
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } },
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: meta } },
    ]);
    expect(answers[0]).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        instructions: "Report to your manager.",
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "player-one", version: "1" } },
      },
    });
    expect(answers[1]).toEqual({ jsonrpc: "2.0", id: 2, result: { tools: CATALOGUE.tools } });
    expect(answers[2]).toEqual({ jsonrpc: "2.0", id: 3, result: { echoed: "tools/list" } });
    expect(relay.seen.map((message) => message.method)).toEqual([ARC_MCP_ATTACHED_NOTIFICATION, "tools/list"]);
  });

  it("does not emit the attach notification if the harness stops before listing tools", async () => {
    const relay = await standInRelay(CATALOGUE);
    await runBridge({ [HARNESS_ARC_MCP_RELAY_ENV]: relay.socketPath }, [
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: {} },
    ]);
    expect(relay.seen).toEqual([]);
  });

  it("relays server/discover when the greeting carries no catalogue", async () => {
    const relay = await standInRelay({});
    const { answers } = await runBridge({ [HARNESS_ARC_MCP_RELAY_ENV]: relay.socketPath }, [
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: {} },
    ]);
    expect(answers).toEqual([{ jsonrpc: "2.0", id: 1, result: { echoed: "server/discover" } }]);
  });

  it("relays initialize itself when the greeting carries no catalogue", async () => {
    const relay = await standInRelay({});
    const { answers } = await runBridge({ [HARNESS_ARC_MCP_RELAY_ENV]: relay.socketPath }, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    ]);
    expect(answers).toEqual([{ jsonrpc: "2.0", id: 1, result: { echoed: "initialize" } }]);
  });

  it("holds what the harness sends before the greeting, then answers it", async () => {
    const relay = await standInRelay(CATALOGUE, 150);
    const { answers } = await runBridge({ [HARNESS_ARC_MCP_RELAY_ENV]: relay.socketPath }, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ]);
    expect(answers.map((answer) => answer.id)).toEqual([1, 2]);
    expect(answers[1]).toEqual({ jsonrpc: "2.0", id: 2, result: { echoed: "ping" } });
  });

  it("answers every waiting request with an error when the relay goes, and ends", async () => {
    const relay = await standInRelay();
    const { answers, code } = await runBridge({ [HARNESS_ARC_MCP_RELAY_ENV]: relay.socketPath }, [
      { jsonrpc: "2.0", id: 7, method: "hang_up" },
    ]);
    expect(code).toBe(0);
    expect(answers).toEqual([
      { jsonrpc: "2.0", id: 7, error: { code: -32000, message: "Player One's MCP could not be reached." } },
    ]);
  });

  // Security review of S1 (Windows named pipe squatting): once the relay closes, another account could claim the
  // freed pipe name, so the bridge must have only one `connect(` call and exit on close/error — never reconnecting.
  it("contains only a single connect() call, with no reconnect loop", () => {
    expect(ARC_MCP_BRIDGE_SCRIPT.match(/\bconnect\s*\(/gu)).toHaveLength(1);
  });

  it("drops a line that is not one JSON-RPC object, and a relay answer that is not JSON, without stopping", async () => {
    const relay = await standInRelay();
    const { answers } = await runBridge({ [HARNESS_ARC_MCP_RELAY_ENV]: relay.socketPath }, [
      "not json",
      "[1,2,3]",
      { jsonrpc: "2.0", id: 1, method: "ping" },
    ]);
    expect(answers).toEqual([{ jsonrpc: "2.0", id: 1, result: { echoed: "ping" } }]);
    expect(relay.seen).toHaveLength(1);
  });

  it("ends at once, reaching nothing, when its environment names no socket", async () => {
    const { code, answers } = await runBridge({}, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    expect(code).toBe(2);
    expect(answers).toEqual([]);
  });

  it("is a fixed script on its command line, with the socket's path in its environment and no secret anywhere", () => {
    const here = arcMcpBridgeServer({ relayPath: "/tmp/p1mcp-x/s", onComputer: false });
    const there = arcMcpBridgeServer({ relayPath: "/home/sam/.cache/sidekick-relay-0123/s", onComputer: true });
    expect(here).toEqual({
      name: ARC_MCP_SERVER_NAME,
      command: process.execPath,
      args: ["--input-type=module", "-e", ARC_MCP_BRIDGE_SCRIPT],
      env: [{ name: HARNESS_ARC_MCP_RELAY_ENV, value: "/tmp/p1mcp-x/s" }],
    });
    // On a computer it is the Node on that account's path, since the gateway's own is not there.
    expect(there.command).toBe("node");
    expect(there.args).toEqual(here.args);
    expect(ARC_MCP_BRIDGE_SCRIPT).not.toMatch(/eh_|Bearer|fetch\(|http:/u);
  });
});
