import type { IncomingMessage, ServerResponse } from "node:http";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { TEAMMATE_SEND_TOOL_NAME, TEAMMATE_TOOL_NAME } from "../agents/tools/policy/teammate-tools.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import type { ApiKeyRecord } from "../gateway/api-keys-store.js";
import { dispatchGatewayMethodAs } from "../gateway/server-plugins.js";
import { VERSION } from "../version.js";
import { buildApiKeyCaller, toolsForScopes } from "./caller.js";
import type { HarnessSessionPrincipal } from "./harness-session/credential.js";
import { readHarnessSkill } from "./harness-skill.js";
import { harnessSessionInstructions, mcpServerInstructions } from "./instructions.js";
import { calledToolNames, listsTools } from "./json-rpc-body.js";
import { harnessSessionActor, type McpSessionActor } from "./session-actor.js";
import { type McpCheckableTool, prepareCheckedMcpToolArguments } from "./tool-arguments.js";
import { type McpConnection, type McpSessionToolDefinition, McpToolError } from "./tool-definition.js";
import { type McpCallToolResult, mcpToolErrorResult, runMcpSessionTool, runMcpTool } from "./tool-runner.js";
import { MCP_TOOLS } from "./tools/index.js";
import { buildSessionAgentTools } from "./tools/session-agent-tools.js";
import { SESSION_LOCK_TOOL } from "./tools/session-arc.js";
import { sessionListedToolNames } from "./tools/session-listed-tools.js";
import { SESSION_MCP_SERVERS_TOOL } from "./tools/session-mcp-servers.js";
import {
  SESSION_TOOLS_CALL_NAME,
  SESSION_TOOLS_LOAD_NAME,
  SESSION_TOOLS_SEARCH_NAME,
} from "./tools/session-tool-loading-names.js";
import { buildSessionToolLoadingTools } from "./tools/session-tool-loading.js";
import { MCP_SESSION_TOOLS } from "./tools/session-tools.js";

/**
 * The harness contact's short handle, read from the contacts directory only
 * when a tool asks (`setup`), so an ordinary request costs no contacts read
 * and no key needs a contacts RPC. A merged contact answers the contact it
 * went into.
 */
function readContactHandle(contactId: string): string | null {
  return getContact(contactId)?.handle || null;
}

/**
 * The MCP half of `/mcp`, loaded on the first request rather than at boot
 * (`http-route.ts` has already refused anything unauthenticated, oversized or
 * over budget).
 *
 * Stateless: a new server and transport per request, no session id, a plain
 * JSON answer, nothing kept between calls (private-repo/1p/plans/easy-mcp/PLAN.md,
 * "Endpoint"). The server registers only the tools the caller may use, so
 * `tools/list` shows exactly those and a call to any other tool is answered
 * "not found" by the SDK itself: a key gets the tools its scopes open, each
 * one or two in-process RPCs made as the harness (`dispatchGatewayMethodAs`);
 * a harness session's credential gets the session tools
 * and its agent's own tools by its policy (`tools/session-agent-tools.ts`),
 * built only for a request that lists the tools or calls one of them, so a
 * `manager_respond` call costs no tool set. Its list shows only the agent tools
 * the session loads (`buildHarnessSessionServer`); a call reaches every one.
 */
export async function serveMcpRequest(params: {
  req: IncomingMessage;
  res: ServerResponse;
  body: unknown;
  key: ApiKeyRecord;
  /** The origin the harness reached this instance at (`http-route.ts`). */
  origin: string | null;
}): Promise<void> {
  const { req, res, body, key, origin } = params;
  const server = buildKeyServer(key, origin);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/**
 * One JSON-RPC message of a harness session Arc runs, answered inside the gateway
 * (`harness-session/in-process.ts` has refused anything without a live credential, oversized or over budget): the
 * same stateless server a key gets over HTTP, joined to the caller by an in-memory pair instead of a socket. Answers
 * the server's response to a request, or nothing for a notification. Notifications the server sends while it works
 * are dropped, as the HTTP door's plain JSON answer drops them.
 */
export async function serveHarnessSessionMessage(params: {
  session: HarnessSessionPrincipal;
  message: JSONRPCMessage;
  signal?: AbortSignal;
  /** Told when answering changed the session's tool list (`tools/session-tool-loading.ts`). */
  onToolsChanged?: () => void;
}): Promise<JSONRPCMessage | undefined> {
  const { message } = params;
  const server = await buildHarnessSessionServer(
    harnessSessionActor(params.session),
    message,
    params.onToolsChanged ?? (() => {}),
  );
  const [caller, served] = InMemoryTransport.createLinkedPair();
  const id = "id" in message ? message.id : undefined;
  const answered = new Promise<JSONRPCMessage | undefined>((resolve) => {
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's Transport has handler slots, not events.
    caller.onmessage = (reply) => {
      if (id !== undefined && "id" in reply && reply.id === id && ("result" in reply || "error" in reply)) {
        resolve(reply);
      }
    };
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's Transport has handler slots, not events.
    caller.onclose = () => resolve(undefined);
    params.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
  });
  try {
    await server.connect(served);
    await caller.start();
    await caller.send(message);
    return id === undefined ? undefined : await answered;
  } finally {
    await caller.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

/**
 * Registers every tool on the MCP server for `tools/list` schema generation and
 * replaces the SDK's default `tools/call` handler so raw arguments pass through
 * `prepareCheckedMcpToolArguments` before Zod can silently strip undeclared keys.
 */
function registerCheckedTools<Tool extends McpCheckableTool & { description: string }>(
  server: McpServer,
  tools: readonly Tool[],
  run: (tool: Tool, args: Record<string, unknown>) => Promise<McpCallToolResult>,
): void {
  const byName = new Map<string, Tool>();
  for (const tool of tools) {
    byName.set(tool.name, tool);
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) => await run(tool, args),
    );
  }
  if (tools.length === 0) {
    return;
  }
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = byName.get(request.params.name);
    if (!tool) {
      return mcpToolErrorResult(new McpToolError("not_found", `Tool ${request.params.name} not found`));
    }
    let checked: Record<string, unknown>;
    try {
      checked = prepareCheckedMcpToolArguments(tool, request.params.arguments);
    } catch (error) {
      return mcpToolErrorResult(
        error instanceof McpToolError
          ? error
          : new McpToolError("invalid_argument", error instanceof Error ? error.message : String(error)),
      );
    }
    return await run(tool, checked);
  });
}

function buildKeyServer(key: ApiKeyRecord, origin: string | null): McpServer {
  const caller = buildApiKeyCaller(key, MCP_TOOLS);
  if (!caller) {
    // The route admits harness keys only (`isHarnessKey`), so this is a bug.
    throw new Error(`key ${key.id} reached the MCP server without a harness caller`);
  }
  const connection: McpConnection = {
    origin,
    contactHandle: async () => readContactHandle(caller.contactId),
  };
  const server = new McpServer(
    { name: "player-one", version: VERSION },
    { instructions: mcpServerInstructions(readHarnessSkill().version) },
  );
  registerCheckedTools(
    server,
    toolsForScopes(MCP_TOOLS, caller.scopes),
    async (tool, args) => await runMcpTool({ tool, caller, args, dispatch: dispatchGatewayMethodAs, connection }),
  );
  return server;
}

/** The session tools a harness session's credential has beside the four shared session tools: its own MCP servers. */
const HARNESS_SESSION_ONLY_TOOLS: readonly McpSessionToolDefinition[] = [SESSION_MCP_SERVERS_TOOL];

/** Every session tool a harness session's credential has, in the order its list shows them. */
const HARNESS_SESSION_TOOLS: readonly McpSessionToolDefinition[] = [
  ...MCP_SESSION_TOOLS,
  ...HARNESS_SESSION_ONLY_TOOLS,
];

/**
 * The session tools a harness needs only now and then (a lock its brief names, a server of its own): served and
 * called as the rest, but listed only once the session loads them, as its agent's tools are, wherever it has the
 * tools that find and load them.
 */
const ON_DEMAND_SESSION_TOOL_NAMES: ReadonlySet<string> = new Set([
  SESSION_LOCK_TOOL.name,
  SESSION_MCP_SERVERS_TOOL.name,
]);

/** The session tools that act without its agent's own tools: a call to one of them builds no tool set. */
const SELF_CONTAINED_TOOL_NAMES: ReadonlySet<string> = new Set(HARNESS_SESSION_TOOLS.map((tool) => tool.name));

/** Every name a session tool holds, so the agent tool door never serves an agent tool by one of them. */
const SESSION_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...SELF_CONTAINED_TOOL_NAMES,
  SESSION_TOOLS_SEARCH_NAME,
  SESSION_TOOLS_LOAD_NAME,
  SESSION_TOOLS_CALL_NAME,
]);

/**
 * A harness session's server: its session tools, and its agent's own when the request needs them. A call reaches any
 * tool it is served; a list shows its session tools but the ones it needs only now and then, and of its agent's tools
 * the few its agent loads from the start and those the session has loaded (`tools/session-listed-tools.ts`). The rest
 * are found, loaded and called through `tools_search`, `tools_load` and `tools_call` (`tools/session-tool-loading.ts`),
 * so a harness starts with a short list, as an Arc agent does.
 */
async function buildHarnessSessionServer(
  actor: McpSessionActor,
  body: unknown,
  onToolsChanged: () => void,
): Promise<McpServer> {
  const lists = listsTools(body);
  const called = calledToolNames(body);
  const needsLoadingTools =
    lists ||
    called.some(
      (name) =>
        name === SESSION_TOOLS_SEARCH_NAME || name === SESSION_TOOLS_LOAD_NAME || name === SESSION_TOOLS_CALL_NAME,
    );
  const calledAgentNames = called.filter((name) => !SESSION_TOOL_NAMES.has(name));
  const needsAgentTools = needsLoadingTools || calledAgentNames.length > 0;
  const callsMessaging = called.some((name) => name === TEAMMATE_TOOL_NAME || name === TEAMMATE_SEND_TOOL_NAME);
  const agentTools = needsAgentTools
    ? buildSessionAgentTools(
        actor,
        SESSION_TOOL_NAMES,
        undefined,
        needsLoadingTools
          ? { includeSendDoor: callsMessaging }
          : { onlyToolNames: new Set(calledAgentNames), includeSendDoor: callsMessaging },
      )
    : [];
  // An agent with no tools served has nothing to find, so it is given no tools to find them, and its list stays whole.
  const eagerSessionTools = HARNESS_SESSION_TOOLS.filter((tool) => !ON_DEMAND_SESSION_TOOL_NAMES.has(tool.name));
  const onDemand = HARNESS_SESSION_TOOLS.filter((tool) => ON_DEMAND_SESSION_TOOL_NAMES.has(tool.name));
  const loading =
    needsLoadingTools && agentTools.length > 0
      ? buildSessionToolLoadingTools({
          actor,
          universe: [...onDemand, ...agentTools],
          eagerTools: eagerSessionTools,
          onListChanged: onToolsChanged,
        })
      : [];
  if (!lists) {
    return buildSessionToolsServer(actor, harnessSessionInstructions(), [
      ...HARNESS_SESSION_TOOLS,
      ...loading,
      ...agentTools,
    ]);
  }
  const listed = await sessionListedToolNames(actor.agentId, actor.sessionKey);
  // If the kernel lists `teammate_send` but this agent's custom policy holds only `teammate`, keep `teammate` listed
  // so no harness session starts without its messaging tool.
  const effectiveListed =
    listed.has(TEAMMATE_SEND_TOOL_NAME) &&
    !agentTools.some((tool) => tool.name === TEAMMATE_SEND_TOOL_NAME) &&
    agentTools.some((tool) => tool.name === TEAMMATE_TOOL_NAME)
      ? new Set([...listed, TEAMMATE_TOOL_NAME])
      : listed;
  const sessionTools = HARNESS_SESSION_TOOLS.filter(
    (tool) => loading.length === 0 || !ON_DEMAND_SESSION_TOOL_NAMES.has(tool.name) || effectiveListed.has(tool.name),
  );
  return buildSessionToolsServer(actor, harnessSessionInstructions(), [
    ...sessionTools,
    ...loading,
    ...agentTools.filter((tool) => effectiveListed.has(tool.name)),
  ]);
}

/** A harness session's server with exactly these tools, in this order. */
function buildSessionToolsServer(
  actor: McpSessionActor,
  instructions: string,
  tools: readonly McpSessionToolDefinition[],
): McpServer {
  const server = new McpServer({ name: "player-one", version: VERSION }, { instructions });
  registerCheckedTools(server, tools, async (tool, args) => await runMcpSessionTool({ tool, actor, args }));
  return server;
}
