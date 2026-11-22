/**
 * Arc's own MCP inside the ACP connection, for a harness on a paired computer (plan `harness-agents`, decision 11):
 * the session lists it as `{ type: "acp", name, serverId }`, and its adapter sends each MCP request to the client as
 * `mcp/message` (MCP-over-ACP, ACP SDK 2.8.0; Claude Code's adapter, lane F). The client answers it inside the
 * gateway with the session's `eh_` credential (`mcp-server/harness-session/in-process.ts`), which never leaves the
 * gateway's process: no key that opens Arc's tools is on that computer.
 *
 * The adapter speaks MCP 2026-07-28 inside: `server/discover` first, then requests that each carry the protocol
 * version in `_meta`. The gateway's server speaks the 2025 revisions, so `server/discover` is answered from its
 * `initialize` and every other request is passed on as it came. Each answer is the inner MCP outcome, `{ result }` or
 * `{ error }`; a failure of the binding itself is an outer error with the binding's codes.
 */

import { RequestError } from "@agentclientprotocol/sdk";
import { answerHarnessSessionMcp, readHarnessMcpMessage } from "../../mcp-server/harness-session/in-process.js";
import { VERSION } from "../../version.js";

export const MCP_OVER_ACP_METHOD = "mcp/message";
export const MCP_OVER_ACP_PROTOCOL_VERSION = "2026-07-28";
const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
/** The revision the gateway's server is asked in. */
export const ROUTE_PROTOCOL_VERSION = "2025-06-18";

/** The binding's own failures (ACP SDK `McpBindingErrorCode`), never an inner MCP error. */
export const MCP_BINDING_ERROR = { invalidParams: -32602, serverUnavailable: -33001, backendFailed: -33002 } as const;

export type McpOutcome = { result: unknown } | { error: { code: number; message: string; data?: unknown } };

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type McpEnvelope = { serverId: string; requestId: string | number; method: string; params?: Fields };

/** The `mcp/message` request's fields, or why they are not one. */
export function readMcpEnvelope(params: unknown): McpEnvelope {
  const fields = isFields(params) ? params : {};
  const { serverId, requestId, method } = fields;
  if (
    typeof serverId !== "string" ||
    !(typeof requestId === "string" || typeof requestId === "number") ||
    typeof method !== "string" ||
    !/^[\x21-\x7e]{1,128}$/u.test(method) ||
    (fields.params !== undefined && fields.params !== null && !isFields(fields.params))
  ) {
    throw new RequestError(MCP_BINDING_ERROR.invalidParams, "not an mcp/message request");
  }
  return { serverId, requestId, method, ...(isFields(fields.params) ? { params: fields.params } : {}) };
}

export type McpRelayDeps = {
  /** Arc's MCP door inside the gateway (`mcp-server/harness-session/in-process.ts`); tests hand in their own. */
  answer?: typeof answerHarnessSessionMcp;
};

/**
 * One JSON-RPC exchange with Arc's MCP as the session `sessionKey`, answered inside the gateway with the session's own
 * credential: the response's fields. The binding's own failure when the session has no Arc MCP now, or when the
 * door answers a request with nothing.
 */
export async function askArcMcp(
  sessionKey: string,
  message: Fields,
  deps: McpRelayDeps = {},
  signal?: AbortSignal,
): Promise<Fields> {
  const request = readHarnessMcpMessage(message);
  if (!request) {
    throw new RequestError(MCP_BINDING_ERROR.invalidParams, "not an MCP request");
  }
  const answer = await (deps.answer ?? answerHarnessSessionMcp)({
    sessionKey,
    message: request,
    ...(signal ? { signal } : {}),
  });
  if (answer.kind === "none") {
    throw new RequestError(MCP_BINDING_ERROR.serverUnavailable, "this session has no Player One MCP now");
  }
  if (!answer.message) {
    throw new RequestError(MCP_BINDING_ERROR.backendFailed, "Player One's MCP gave no answer");
  }
  return answer.message as Fields;
}

function outcomeOf(message: Fields): McpOutcome {
  if ("result" in message) {
    return { result: message.result };
  }
  const error = isFields(message.error) ? message.error : {};
  return {
    error: {
      code: typeof error.code === "number" ? error.code : -32603,
      message: typeof error.message === "string" ? error.message : "Player One's MCP refused the request",
      ...(error.data !== undefined ? { data: error.data } : {}),
    },
  };
}

/** The request's params without the 2026 envelope keys, which the server's revision does not know. */
function routeParams(params: Fields | undefined): Fields | undefined {
  if (!params) {
    return undefined;
  }
  const meta = isFields(params._meta) ? params._meta : undefined;
  if (!meta) {
    return params;
  }
  const kept = Object.fromEntries(Object.entries(meta).filter(([key]) => !key.startsWith("io.modelcontextprotocol/")));
  const { _meta: _dropped, ...rest } = params;
  return Object.keys(kept).length > 0 ? { ...rest, _meta: kept } : rest;
}

/** Answers one `mcp/message` of the session `sessionKey` from Arc's MCP, inside the gateway. */
export async function relayArcMcpMessage(params: {
  sessionKey: string;
  envelope: McpEnvelope;
  signal?: AbortSignal;
  deps?: McpRelayDeps;
}): Promise<McpOutcome> {
  const deps = params.deps ?? {};
  const { envelope } = params;
  const version = isFields(envelope.params?._meta) ? envelope.params._meta[META_PROTOCOL_VERSION] : undefined;
  if (version !== MCP_OVER_ACP_PROTOCOL_VERSION) {
    return {
      error: {
        code: -32022,
        message: "Unsupported protocol version",
        data: { supported: [MCP_OVER_ACP_PROTOCOL_VERSION], requested: version ?? null },
      },
    };
  }
  if (envelope.method === "ping") {
    return { result: {} };
  }
  if (envelope.method === "server/discover") {
    const answer = await askArcMcp(
      params.sessionKey,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: ROUTE_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "arc-mcp-over-acp", version: VERSION },
        },
      },
      deps,
      params.signal,
    );
    const initialized = outcomeOf(answer);
    if ("error" in initialized) {
      return initialized;
    }
    const result = isFields(initialized.result) ? initialized.result : {};
    return {
      result: {
        supportedVersions: [MCP_OVER_ACP_PROTOCOL_VERSION],
        capabilities: isFields(result.capabilities) ? result.capabilities : {},
        ...(typeof result.instructions === "string" ? { instructions: result.instructions } : {}),
        ...(isFields(result.serverInfo) ? { _meta: { [META_SERVER_INFO]: result.serverInfo } } : {}),
      },
    };
  }
  const inner = routeParams(envelope.params);
  return outcomeOf(
    await askArcMcp(
      params.sessionKey,
      { jsonrpc: "2.0", id: 1, method: envelope.method, ...(inner ? { params: inner } : {}) },
      deps,
      params.signal,
    ),
  );
}
