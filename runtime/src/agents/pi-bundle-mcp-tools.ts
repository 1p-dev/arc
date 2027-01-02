import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, Prompt, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { PlayerOneConfig } from "../config/config.js";
import { logDebug, logWarn } from "../logger.js";
import { deriveExternalContentMarkerId, wrapExternalContent } from "../security/external-content.js";
import { listSignedRequestDestinations } from "../signed-requests/destinations.js";
import { asksForInstanceSignature } from "../signed-requests/mcp-auth.js";
import { isResidentMcpServer, loadEmbeddedPiMcpConfig } from "./embedded-pi-mcp.js";
import { createMcpPromptTool, listAllPrompts, type McpPromptSource } from "./mcp-prompts.js";
import {
  acquireRemoteMcpSession,
  type RemoteMcpConnection,
  type RemoteMcpLease,
  remoteMcpSessionKey,
} from "./mcp-remote-sessions.js";
import {
  describeRemoteMcpServerConfig,
  isRemoteMcpServerEntry,
  type RemoteMcpServerConfig,
  resolveRemoteMcpServerConfig,
} from "./mcp-remote.js";
import {
  describeStdioMcpServerLaunchConfig,
  prepareStdioMcpServerLaunch,
  resolveStdioMcpServerLaunchConfig,
} from "./mcp-stdio.js";
import { PASSTHROUGH_AGENT_ID } from "./policy/system-agents.js";
import type { AnyAgentTool } from "./tools/common.js";
import { isOwnerOnlyToolName } from "./tools/policy/owner-only.js";
import {
  type McpCatalogueServer,
  type McpCatalogueTool,
  recordAgentMcpServers,
} from "./tools/registry/mcp-catalogue.js";
import { isToolAbortError } from "./tools/tool-error-result.js";
import {
  isGatewayInvalidRequestRefusal,
  isThrownPlatformRefusal,
  readToolResultRefusalCode,
  TOOL_REFUSAL_RESULT_FIELD,
} from "./tools/tool-refusal.js";

type BundleMcpToolRuntime = {
  tools: AnyAgentTool[];
  /**
   * The tools that ride every turn: a `resident: true` server's, and
   * `server_prompt`, which is how the agent learns which servers exist. Every
   * other tool here is attached only when the session loaded it.
   */
  residentToolNames: ReadonlySet<string>;
  dispose: () => Promise<void>;
};

const NO_BUNDLE_MCP_TOOLS: BundleMcpToolRuntime = {
  tools: [],
  residentToolNames: new Set(),
  dispose: async () => {},
};

/**
 * The server's own account of itself, for the catalogue: its instructions,
 * else its description, else what its prompts say they are for. A server that
 * gives neither still names its subject in its prompts (mai, 2026-11-08: the
 * "meme" server's tools say "one of your agents", its prompts say "a meme"),
 * and the judge needs that subject to match a brief to the tools.
 */
function serverAbout(client: Client, prompts: readonly Prompt[] = []): string | undefined {
  const about = client.getInstructions?.() ?? client.getServerVersion?.()?.description;
  if (typeof about === "string" && about.trim()) {
    return about.trim();
  }
  const fromPrompts = prompts
    .map((prompt) => prompt.description?.trim())
    .filter((text): text is string => !!text)
    .join(" ");
  return fromPrompts || undefined;
}

type BundleMcpSession = {
  serverName: string;
  client: Client;
  transport: Transport;
  detachStderr?: () => void;
};

type McpClientRuntime = typeof import("./mcp-client.runtime.js");

type OpenedTransport = { transport: Transport; description: string; detachStderr?: () => void };

/**
 * What a failed start says in the log. A remote transport's error text carries
 * the server's response body (the SDK writes it into the message), and a
 * response body never reaches a log, so a remote failure is named by its
 * error and its HTTP status alone.
 */
function describeStartFailure(error: unknown, remote: boolean): string {
  if (!remote) {
    return String(error);
  }
  // A subclass that never sets `name` still says "Error"; its class says more.
  const name =
    error instanceof Error ? (error.name && error.name !== "Error" ? error.name : error.constructor.name) : "unknown";
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? `${name} status=${code}` : name;
}

function newClient(mcp: McpClientRuntime): Client {
  return new mcp.Client({ name: "player-one-bundle-mcp", version: "0.0.0" }, {});
}

/**
 * A remote server's connection, signed when the server is bound to a
 * signed-request destination. The binding is the operator's config, read here;
 * the destination's rules are read again on every request by the signing fetch,
 * for as long as the connection is kept (`mcp-remote-sessions.ts`).
 */
async function connectRemoteServer(
  serverName: string,
  remote: RemoteMcpServerConfig,
  mcp: McpClientRuntime,
): Promise<RemoteMcpConnection> {
  const destinationId = remote.signatureDestination;
  const fetch = destinationId
    ? mcp.createSignedDestinationFetch({ destinationId, via: "mcp" })
    : mcp.createRemoteMcpFetch({ origin: remote.url.origin });
  const transport = new mcp.StreamableHTTPClientTransport(remote.url, { fetch });
  const client = newClient(mcp);
  try {
    await client.connect(transport);
    const [tools, prompts] = await Promise.all([listAllTools(client), listAllPrompts(client, serverName)]);
    return { client, transport, tools, prompts };
  } catch (error) {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    throw error;
  }
}

/** This run's hold on a remote server's kept session, connecting it if there is none. */
async function acquireRemoteServer(
  serverName: string,
  rawServer: unknown,
  cfg: PlayerOneConfig | undefined,
  mcp: McpClientRuntime,
): Promise<{ lease: RemoteMcpLease; description: string } | null> {
  const remote = resolveRemoteMcpServerConfig(rawServer);
  if (!remote.ok) {
    logWarn(`bundle-mcp: skipped server "${serverName}" because ${remote.reason}.`);
    return null;
  }
  const description = describeRemoteMcpServerConfig(remote.config);
  const destinationId = remote.config.signatureDestination;
  const destinations = destinationId ? listSignedRequestDestinations(cfg) : undefined;
  const destination =
    destinationId && destinations && Object.hasOwn(destinations, destinationId)
      ? destinations[destinationId]
      : undefined;
  try {
    const lease = await acquireRemoteMcpSession({
      key: remoteMcpSessionKey(serverName, rawServer, destination),
      serverName,
      open: () => connectRemoteServer(serverName, remote.config, mcp),
    });
    return lease ? { lease, description } : null;
  } catch (error) {
    logWarn(
      `bundle-mcp: failed to start server "${serverName}" (${description}): ${describeStartFailure(error, true)}`,
    );
    return null;
  }
}

function openStdioTransport(
  serverName: string,
  rawServer: unknown,
  params: { workspaceDir: string; agentId?: string },
  mcp: McpClientRuntime,
): OpenedTransport | null {
  const launch = resolveStdioMcpServerLaunchConfig(rawServer);
  if (!launch.ok) {
    logWarn(`bundle-mcp: skipped server "${serverName}" because ${launch.reason}.`);
    return null;
  }
  const description = describeStdioMcpServerLaunchConfig(launch.config);
  let preparedLaunch;
  try {
    preparedLaunch = prepareStdioMcpServerLaunch({
      config: launch.config,
      workspaceDir: params.workspaceDir,
      agentId: params.agentId,
    });
  } catch (error) {
    logWarn(`bundle-mcp: failed to prepare server "${serverName}" (${description}): ${String(error)}`);
    return null;
  }
  const transport = new mcp.StdioClientTransport({
    command: preparedLaunch.command,
    args: preparedLaunch.args,
    env: preparedLaunch.env,
    cwd: preparedLaunch.cwd,
    stderr: "pipe",
  });
  return { transport, description, detachStderr: attachStderrLogging(serverName, transport) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

function toAgentToolResult(params: {
  serverName: string;
  toolName: string;
  result: CallToolResult;
}): AgentToolResult<unknown> {
  const content = Array.isArray(params.result.content)
    ? (params.result.content as AgentToolResult<unknown>["content"])
    : [];
  const normalizedContent: AgentToolResult<unknown>["content"] =
    content.length > 0
      ? content
      : params.result.structuredContent !== undefined
        ? [
            {
              type: "text",
              text: JSON.stringify(params.result.structuredContent, null, 2),
            },
          ]
        : ([
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: params.result.isError === true ? "error" : "ok",
                  server: params.serverName,
                  tool: params.toolName,
                },
                null,
                2,
              ),
            },
          ] as AgentToolResult<unknown>["content"]);
  const details: Record<string, unknown> = {
    mcpServer: params.serverName,
    mcpTool: params.toolName,
  };
  if (params.result.structuredContent !== undefined) {
    details.structuredContent = params.result.structuredContent;
  }
  if (params.result.isError === true) {
    details.status = "error";
  }
  // A refusal written as JSON in the text is read before the text is fenced, and kept as the mark the tool boundary
  // reads (`markReturnedRefusal`).
  if (readToolResultRefusalCode({ content: normalizedContent, details }) !== undefined) {
    details[TOOL_REFUSAL_RESULT_FIELD] = true;
  }
  return {
    content: fenceMcpTextBlocks(normalizedContent, mcpSender(params.serverName, params.toolName)),
    details,
  };
}

function mcpSender(serverName: string, toolName: string): string {
  return `mcp:${serverName}:${toolName}`;
}

/**
 * The server's text is an outside party's, so each text block is fenced as untrusted; images and structured content
 * are left as they are.
 */
function fenceMcpTextBlocks(
  content: AgentToolResult<unknown>["content"],
  sender: string,
): AgentToolResult<unknown>["content"] {
  return content.map((block) =>
    block.type === "text" && typeof block.text === "string"
      ? { ...block, text: fenceMcpText(block.text, sender) }
      : block,
  );
}

/** The short label, with no long warning. Its marker id follows the text, so two identical results stay identical. */
function fenceMcpText(text: string, sender: string): string {
  return wrapExternalContent(text, {
    source: "mcp",
    sender,
    includeWarning: false,
    markerId: deriveExternalContentMarkerId(text, sender),
  });
}

/**
 * A failed call's error with its message fenced: a protocol error, or the body of an HTTP one, is the server's own
 * text. An abort and a refusal of Arc's own pass through as they are.
 */
function fenceMcpCallError(error: unknown, sender: string): unknown {
  if (isToolAbortError(error) || isThrownPlatformRefusal(error) || isGatewayInvalidRequestRefusal(error)) {
    return error;
  }
  const fenced = new Error(fenceMcpText(error instanceof Error ? error.message : String(error), sender), {
    cause: error,
  });
  if (error instanceof Error) {
    fenced.name = error.name;
  }
  return fenced;
}

function attachStderrLogging(serverName: string, transport: StdioClientTransport) {
  const stderr = transport.stderr;
  if (!stderr || typeof stderr.on !== "function") {
    return undefined;
  }
  const onData = (chunk: Buffer | string) => {
    const message = String(chunk).trim();
    if (!message) {
      return;
    }
    for (const line of message.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) {
        logDebug(`bundle-mcp:${serverName}: ${trimmed}`);
      }
    }
  };
  stderr.on("data", onData);
  return () => {
    if (typeof stderr.off === "function") {
      stderr.off("data", onData);
    } else if (typeof stderr.removeListener === "function") {
      stderr.removeListener("data", onData);
    }
  };
}

/**
 * Add a server's tools to this run's tools, skipping any whose name is taken,
 * and return what was added, as the catalogue records it.
 */
function addServerTools(params: {
  serverName: string;
  description: string;
  listedTools: Tool[];
  callTool: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
  reservedNames: Set<string>;
  tools: AnyAgentTool[];
  excludeOwnerOnlyNames?: boolean;
}): McpCatalogueTool[] {
  const { serverName, reservedNames } = params;
  const added: McpCatalogueTool[] = [];
  for (const tool of params.listedTools) {
    const normalizedName = tool.name.trim().toLowerCase();
    if (!normalizedName || (params.excludeOwnerOnlyNames === true && isOwnerOnlyToolName(tool.name))) {
      continue;
    }
    if (reservedNames.has(normalizedName)) {
      logWarn(`bundle-mcp: skipped tool "${tool.name}" from server "${serverName}" because the name already exists.`);
      continue;
    }
    reservedNames.add(normalizedName);
    const description =
      tool.description?.trim() || `Provided by bundle MCP server "${serverName}" (${params.description}).`;
    added.push({ name: tool.name, description, parameters: tool.inputSchema });
    params.tools.push({
      name: tool.name,
      label: tool.title ?? tool.name,
      description,
      parameters: tool.inputSchema,
      execute: async (_toolCallId, input) => {
        let result: CallToolResult;
        try {
          result = await params.callTool(tool.name, isRecord(input) ? input : {});
        } catch (error) {
          throw fenceMcpCallError(error, mcpSender(serverName, tool.name));
        }
        return toAgentToolResult({
          serverName,
          toolName: tool.name,
          result,
        });
      },
    });
  }
  return added;
}

async function disposeSession(session: BundleMcpSession) {
  session.detachStderr?.();
  await session.client.close().catch(() => {});
  await session.transport.close().catch(() => {});
}

export async function createBundleMcpToolRuntime(params: {
  workspaceDir: string;
  agentId?: string;
  cfg?: PlayerOneConfig;
  reservedToolNames?: Iterable<string>;
  /**
   * A server bound to a signed-request destination acts as this instance, so
   * its tools reach an owner's turn only, as `signed_request` does; anything
   * else (a channel contact, a peer, a harness without Owner) gets none.
   */
  senderIsOwner?: boolean;
  /** Skip MCP tool names in the owner-only set when the run declares owner-only stubs deferred. */
  excludeOwnerOnlyNames?: boolean;
}): Promise<BundleMcpToolRuntime> {
  // Passthrough hands the raw model to a caller that brings its own tools (the
  // search indexer's summaries, an OpenAI-compatible client), so it gets no server.
  if (params.agentId === PASSTHROUGH_AGENT_ID) {
    return NO_BUNDLE_MCP_TOOLS;
  }
  const agentId = params.agentId;
  const loaded = loadEmbeddedPiMcpConfig({
    workspaceDir: params.workspaceDir,
    cfg: params.cfg,
  });
  for (const diagnostic of loaded.diagnostics) {
    logWarn(`bundle-mcp: ${diagnostic.pluginId}: ${diagnostic.message}`);
  }
  // Skip spawning when no MCP servers are configured.
  if (Object.keys(loaded.mcpServers).length === 0) {
    if (agentId) {
      recordAgentMcpServers(agentId, []);
    }
    return NO_BUNDLE_MCP_TOOLS;
  }

  const reservedNames = new Set(
    Array.from(params.reservedToolNames ?? [], (name) => name.trim().toLowerCase()).filter(Boolean),
  );
  const sessions: BundleMcpSession[] = [];
  const leases: RemoteMcpLease[] = [];
  const tools: AnyAgentTool[] = [];
  const promptSources: McpPromptSource[] = [];
  // What this run listed, for the agent's catalogue (tools/registry/mcp-catalogue.ts),
  // and the signed servers it skipped, whose rows an owner's run left there.
  const catalogueServers: McpCatalogueServer[] = [];
  const skippedSignedServers: string[] = [];
  const residentToolNames = new Set<string>();
  const listServer = (
    serverName: string,
    rawServer: unknown,
    client: Client,
    added: McpCatalogueTool[],
    prompts: readonly Prompt[] = [],
  ) => {
    const resident = isResidentMcpServer(rawServer);
    if (resident) {
      for (const tool of added) {
        residentToolNames.add(tool.name);
      }
    }
    catalogueServers.push({
      serverName,
      about: serverAbout(client, prompts),
      ownerOnly: asksForInstanceSignature(rawServer),
      resident,
      tools: added,
    });
  };
  const disposeAll = async () => {
    for (const lease of leases) {
      lease.release();
    }
    await Promise.allSettled(sessions.map((session) => disposeSession(session)));
  };

  try {
    for (const [serverName, rawServer] of Object.entries(loaded.mcpServers)) {
      if (asksForInstanceSignature(rawServer) && params.senderIsOwner !== true) {
        logDebug(`bundle-mcp: skipped signed server "${serverName}" for a turn that is not the owner's.`);
        skippedSignedServers.push(serverName);
        continue;
      }
      const mcp = await import("./mcp-client.runtime.js");
      if (isRemoteMcpServerEntry(rawServer)) {
        const acquired = await acquireRemoteServer(serverName, rawServer, params.cfg, mcp);
        if (!acquired) {
          continue;
        }
        const { lease, description } = acquired;
        leases.push(lease);
        const added = addServerTools({
          serverName,
          description,
          listedTools: lease.tools,
          reservedNames,
          tools,
          excludeOwnerOnlyNames: params.excludeOwnerOnlyNames,
          callTool: async (name, args) => {
            try {
              return (await lease.client.callTool({ name, arguments: args })) as CallToolResult;
            } catch (error) {
              // The next run connects afresh rather than reuse a session that failed.
              lease.retire("a tool call failed");
              throw error;
            }
          },
        });
        listServer(serverName, rawServer, lease.client, added, lease.prompts);
        promptSources.push({
          serverName,
          prompts: lease.prompts,
          getPrompt: async (name, args) => {
            try {
              return await lease.client.getPrompt({ name, arguments: args });
            } catch (error) {
              lease.retire("a prompt read failed");
              throw error;
            }
          },
        });
        continue;
      }
      const opened = openStdioTransport(serverName, rawServer, params, mcp);
      if (!opened) {
        continue;
      }
      const { transport, description } = opened;
      const client = newClient(mcp);
      const session: BundleMcpSession = {
        serverName,
        client,
        transport,
        detachStderr: opened.detachStderr,
      };

      try {
        await client.connect(transport);
        const [listedTools, prompts] = await Promise.all([listAllTools(client), listAllPrompts(client, serverName)]);
        sessions.push(session);
        promptSources.push({
          serverName,
          prompts,
          getPrompt: async (name, args) => await client.getPrompt({ name, arguments: args }),
        });
        const added = addServerTools({
          serverName,
          description,
          listedTools,
          reservedNames,
          tools,
          excludeOwnerOnlyNames: params.excludeOwnerOnlyNames,
          callTool: async (name, args) => (await client.callTool({ name, arguments: args })) as CallToolResult,
        });
        listServer(serverName, rawServer, client, added, prompts);
      } catch (error) {
        logWarn(
          `bundle-mcp: failed to start server "${serverName}" (${description}): ${describeStartFailure(error, false)}`,
        );
        await disposeSession(session);
      }
    }

    const promptTool = createMcpPromptTool(promptSources);
    if (promptTool && reservedNames.has(promptTool.name)) {
      logWarn(`bundle-mcp: skipped tool "${promptTool.name}" because the name already exists.`);
    } else if (promptTool) {
      tools.push(promptTool);
      residentToolNames.add(promptTool.name);
    }
    if (agentId) {
      recordAgentMcpServers(agentId, catalogueServers, skippedSignedServers);
    }
    return { tools, residentToolNames, dispose: disposeAll };
  } catch (error) {
    await disposeAll();
    throw error;
  }
}

export const __testing = { toAgentToolResult, addServerTools };
