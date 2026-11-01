import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { PlayerOneConfig } from "../config/config.js";
import { logDebug, logWarn } from "../logger.js";
import { asksForInstanceSignature } from "../signed-requests/mcp-auth.js";
import { loadEmbeddedPiMcpConfig } from "./embedded-pi-mcp.js";
import { describeRemoteMcpServerConfig, isRemoteMcpServerEntry, resolveRemoteMcpServerConfig } from "./mcp-remote.js";
import {
  describeStdioMcpServerLaunchConfig,
  prepareStdioMcpServerLaunch,
  resolveStdioMcpServerLaunchConfig,
} from "./mcp-stdio.js";
import type { AnyAgentTool } from "./tools/common.js";

type BundleMcpToolRuntime = {
  tools: AnyAgentTool[];
  dispose: () => Promise<void>;
};

type BundleMcpSession = {
  serverName: string;
  client: Client;
  transport: Transport;
  detachStderr?: () => void;
};

type McpClientRuntime = typeof import("./mcp-client.runtime.js");

type OpenedTransport = { transport: Transport; description: string; detachStderr?: () => void; remote?: boolean };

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

/**
 * A remote server's transport, signed when the server is bound to a
 * signed-request destination. The binding is the operator's config, read here;
 * the destination's rules are read again on every request by the signing fetch.
 */
function openRemoteTransport(serverName: string, rawServer: unknown, mcp: McpClientRuntime): OpenedTransport | null {
  const remote = resolveRemoteMcpServerConfig(rawServer);
  if (!remote.ok) {
    logWarn(`bundle-mcp: skipped server "${serverName}" because ${remote.reason}.`);
    return null;
  }
  const destinationId = remote.config.signatureDestination;
  const fetch = destinationId
    ? mcp.createSignedDestinationFetch({ destinationId, via: "mcp" })
    : mcp.createRemoteMcpFetch({ origin: remote.config.url.origin });
  const transport = new mcp.StreamableHTTPClientTransport(remote.config.url, { fetch });
  return { transport, description: describeRemoteMcpServerConfig(remote.config), remote: true };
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

async function listAllTools(client: Client) {
  const tools: Awaited<ReturnType<Client["listTools"]>>["tools"] = [];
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
  return {
    content: normalizedContent,
    details,
  };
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
}): Promise<BundleMcpToolRuntime> {
  const loaded = loadEmbeddedPiMcpConfig({
    workspaceDir: params.workspaceDir,
    cfg: params.cfg,
  });
  for (const diagnostic of loaded.diagnostics) {
    logWarn(`bundle-mcp: ${diagnostic.pluginId}: ${diagnostic.message}`);
  }
  // Skip spawning when no MCP servers are configured.
  if (Object.keys(loaded.mcpServers).length === 0) {
    return { tools: [], dispose: async () => {} };
  }

  const reservedNames = new Set(
    Array.from(params.reservedToolNames ?? [], (name) => name.trim().toLowerCase()).filter(Boolean),
  );
  const sessions: BundleMcpSession[] = [];
  const tools: AnyAgentTool[] = [];

  try {
    for (const [serverName, rawServer] of Object.entries(loaded.mcpServers)) {
      if (asksForInstanceSignature(rawServer) && params.senderIsOwner !== true) {
        logDebug(`bundle-mcp: skipped signed server "${serverName}" for a turn that is not the owner's.`);
        continue;
      }
      const mcp = await import("./mcp-client.runtime.js");
      const opened = isRemoteMcpServerEntry(rawServer)
        ? openRemoteTransport(serverName, rawServer, mcp)
        : openStdioTransport(serverName, rawServer, params, mcp);
      if (!opened) {
        continue;
      }
      const { transport, description } = opened;
      const client = new mcp.Client(
        {
          name: "player-one-bundle-mcp",
          version: "0.0.0",
        },
        {},
      );
      const session: BundleMcpSession = {
        serverName,
        client,
        transport,
        detachStderr: opened.detachStderr,
      };

      try {
        await client.connect(transport);
        const listedTools = await listAllTools(client);
        sessions.push(session);
        for (const tool of listedTools) {
          const normalizedName = tool.name.trim().toLowerCase();
          if (!normalizedName) {
            continue;
          }
          if (reservedNames.has(normalizedName)) {
            logWarn(
              `bundle-mcp: skipped tool "${tool.name}" from server "${serverName}" because the name already exists.`,
            );
            continue;
          }
          reservedNames.add(normalizedName);
          tools.push({
            name: tool.name,
            label: tool.title ?? tool.name,
            description: tool.description?.trim() || `Provided by bundle MCP server "${serverName}" (${description}).`,
            parameters: tool.inputSchema,
            execute: async (_toolCallId, input) => {
              const result = (await client.callTool({
                name: tool.name,
                arguments: isRecord(input) ? input : {},
              })) as CallToolResult;
              return toAgentToolResult({
                serverName,
                toolName: tool.name,
                result,
              });
            },
          });
        }
      } catch (error) {
        logWarn(
          `bundle-mcp: failed to start server "${serverName}" (${description}): ${describeStartFailure(error, opened.remote === true)}`,
        );
        await disposeSession(session);
      }
    }

    return {
      tools,
      dispose: async () => {
        await Promise.allSettled(sessions.map((session) => disposeSession(session)));
      },
    };
  } catch (error) {
    await Promise.allSettled(sessions.map((session) => disposeSession(session)));
    throw error;
  }
}
