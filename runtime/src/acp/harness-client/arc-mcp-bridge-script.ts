/**
 * Arc's MCP bridge: the stdio MCP server a harness starts for Arc's own MCP, on this installation and on a paired
 * computer alike (`mcp.arcMcp` `stdio-bridge`, `canon/harnesses/types.ts`). It is one fixed script, run as
 * `node --input-type=module -e <script>`, so nothing has to be installed where the harness runs: Node is already
 * there, since every adapter starts through it.
 *
 * It holds no secret and makes no network call. Its upstream is the Unix socket `HARNESS_ARC_MCP_RELAY_ENV` names: the
 * gateway's own here (`arc-mcp-relay-socket.ts`), Sidekick's on a paired computer, which carries the bytes over its
 * stream. Either way the gateway answers each line as the session's own credential (`arc-mcp-relay.ts`).
 *
 * The first line from upstream is the greeting: the session's catalogue, or `{}`. The bridge answers the harness's
 * `server/discover`, `initialize` and first `tools/list` from it at once, because Kimi Code fixes the tools it gives
 * its model about 30 ms after a session opens (lane G's live check, 21 Nov 2026) and Antigravity CLI drops an MCP
 * server whose `server/discover` does not answer within 5 s (T-137011162840, 1 Dec 2026); everything else goes
 * upstream line by line, and every answer comes back the same way. It takes `notifications/initialized` itself, since
 * the gateway's server is stateless. When upstream closes it answers each request still waiting with an error and ends.
 *
 * Its command line is this fixed text alone (lane E's review, item 13): the socket's path is in its environment.
 */

import { HARNESS_ARC_MCP_RELAY_ENV } from "../../canon/harnesses/index.js";
import type { AcpRuntimeMcpServer } from "../runtime/types.js";
import { MCP_DISCOVER_METHOD, MCP_DISCOVER_PROTOCOL_VERSION, META_SERVER_INFO } from "./arc-mcp-discover.js";

/** The name the harness lists Arc's server under (its tools read `mcp__player-one__...` in Claude Code). */
export const ARC_MCP_SERVER_NAME = "player-one";

/**
 * Notification the bridge writes upstream once it answers `tools/list` from the pre-fetched greeting catalogue,
 * so the gateway's relay knows the harness actually attached and listed tools even when `tools/list` never crossed
 * the wire (T-137011162840).
 */
export const ARC_MCP_ATTACHED_NOTIFICATION = "notifications/arc_mcp_attached";

/** The bridge. Written without template literals, so it can sit in this one; its interpolations are fixed constants. */
export const ARC_MCP_BRIDGE_SCRIPT = String.raw`
import { connect } from "node:net";
import { createInterface } from "node:readline";

const RELAY_ENV = "${HARNESS_ARC_MCP_RELAY_ENV}";
const relayPath = process.env[RELAY_ENV];
if (!relayPath) {
  process.stderr.write("player-one mcp bridge: " + RELAY_ENV + " names no socket\n");
  process.exit(2);
}
const PROTOCOL_VERSION_SHAPE = /^[0-9A-Za-z.-]{1,32}$/;

function catalogueOf(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed.protocolVersion === "string" && PROTOCOL_VERSION_SHAPE.test(parsed.protocolVersion) && Array.isArray(parsed.tools) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function write(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

const waiting = new Map();
const early = [];
let greeted = false;
let catalogue;
let listedFromCatalogue = false;
let upstreamOpen = true;

function keyOf(id) {
  return typeof id + ":" + String(id);
}

function failWaiting() {
  for (const id of waiting.values()) {
    write({ jsonrpc: "2.0", id, error: { code: -32000, message: "Player One's MCP could not be reached." } });
  }
  waiting.clear();
}

const upstream = connect(relayPath);
upstream.setEncoding("utf8");
upstream.on("error", () => {});
upstream.on("close", () => {
  upstreamOpen = false;
  for (const held of early.splice(0)) {
    handle(held);
  }
  failWaiting();
  process.stdout.write("", () => process.exit(0));
});

createInterface({ input: upstream, crlfDelay: Infinity }).on("line", (line) => {
  if (!greeted) {
    greeted = true;
    catalogue = catalogueOf(line);
    for (const held of early.splice(0)) {
      handle(held);
    }
    return;
  }
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message && typeof message === "object" && "id" in message) {
    waiting.delete(keyOf(message.id));
  }
  process.stdout.write(JSON.stringify(message) + "\n");
});

function answerFromCatalogue(request) {
  if (request.method === "notifications/initialized") {
    return true;
  }
  if (!catalogue || request.id === undefined || request.id === null) {
    return false;
  }
  if (request.method === "${MCP_DISCOVER_METHOD}") {
    write({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        supportedVersions: ["${MCP_DISCOVER_PROTOCOL_VERSION}"],
        capabilities: catalogue.capabilities || {},
        ...(typeof catalogue.instructions === "string" ? { instructions: catalogue.instructions } : {}),
        ...(catalogue.serverInfo ? { _meta: { "${META_SERVER_INFO}": catalogue.serverInfo } } : {}),
      },
    });
    return true;
  }
  if (request.method === "initialize") {
    write({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocolVersion: catalogue.protocolVersion,
        capabilities: catalogue.capabilities || {},
        ...(catalogue.serverInfo ? { serverInfo: catalogue.serverInfo } : {}),
        ...(typeof catalogue.instructions === "string" ? { instructions: catalogue.instructions } : {}),
      },
    });
    return true;
  }
  if (request.method === "tools/list" && !listedFromCatalogue && !(request.params && request.params.cursor)) {
    listedFromCatalogue = true;
    if (upstreamOpen) {
      upstream.write(JSON.stringify({ jsonrpc: "2.0", method: "${ARC_MCP_ATTACHED_NOTIFICATION}" }) + "\n");
    }
    write({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        tools: catalogue.tools,
        ...(typeof catalogue.nextCursor === "string" ? { nextCursor: catalogue.nextCursor } : {}),
      },
    });
    return true;
  }
  return false;
}

function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return;
  }
  if (answerFromCatalogue(request)) {
    return;
  }
  const hasId = request.id !== undefined && request.id !== null;
  if (!upstreamOpen) {
    if (hasId) {
      write({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "Player One's MCP could not be reached." } });
    }
    return;
  }
  if (hasId) {
    waiting.set(keyOf(request.id), request.id);
  }
  upstream.write(JSON.stringify(request) + "\n");
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  if (!line.trim()) {
    return;
  }
  if (!greeted) {
    early.push(line);
    return;
  }
  handle(line);
});
input.on("close", () => {
  upstream.end();
});
`;

/**
 * Arc's bridge as a stdio server in a session's `mcpServers`: Node running the fixed script, and the relay's socket in
 * its environment. `node` is the gateway's own here and the one on the path on a paired computer.
 */
export function arcMcpBridgeServer(params: {
  relayPath: string;
  onComputer: boolean;
  /** The Node its place names (`place.findNode()`); without one, as above. */
  node?: string;
}): Extract<AcpRuntimeMcpServer, { command: string }> {
  return {
    name: ARC_MCP_SERVER_NAME,
    command: params.node ?? (params.onComputer ? "node" : process.execPath),
    args: ["--input-type=module", "-e", ARC_MCP_BRIDGE_SCRIPT],
    env: [{ name: HARNESS_ARC_MCP_RELAY_ENV, value: params.relayPath }],
  };
}
