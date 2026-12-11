/**
 * Arc's MCP for a harness session Arc runs, answered inside the gateway's own process (plan `harness-agents`,
 * decision 12, lane L). Every route a harness takes it by ends here: MCP over ACP for Claude Code
 * (`acp/harness-client/mcp-over-acp.ts`) and the stdio bridge's line relay for every other harness, on this
 * installation and on a paired computer (`acp/harness-client/arc-mcp-relay.ts`).
 *
 * The session's `eh_` credential is looked up here by the session key the caller was bound to when it was made, and
 * never leaves this process: not to a harness, a command line, a file or a computer. A session without a live
 * credential is answered "none", which its caller turns into its own refusal. Nothing is reached over HTTP, so a
 * gateway serving TLS, which has no plain loopback `/mcp`, serves its harnesses the same.
 *
 * The guards are the HTTP door's, in its order: the request budget, the body cap, the per-tool caps (`request-budget.ts`,
 * `budget.ts`), then the same stateless server (`server.runtime.ts`). A message is one JSON-RPC request or notification
 * object: no batch, no response, nothing else.
 */

import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { withoutPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { MCP_BUDGET } from "../budget.js";
import { spendMcpRequestBudget, spendMcpToolBudgets } from "../request-budget.js";
import { type HarnessSessionPrincipal, readHarnessSessionMcpAccess, resolveHarnessSessionToken } from "./credential.js";

/** The JSON-RPC error codes this door answers with itself, never a tool's. */
export const HARNESS_MCP_ERROR = { invalidRequest: -32600, overBudget: -32000, tooLarge: -32001 } as const;

export type HarnessMcpAnswer =
  /** The session holds no live credential: it has no Arc MCP now. */
  | { kind: "none" }
  /**
   * The server's response to a request, or this door's refusal of it; absent for a notification. `toolsChanged` when
   * answering it changed the session's tool list (a `tools_load` that added a tool), so its caller says so to a harness
   * that listens (`notifications/tools/list_changed`, `HARNESS_TOOLS_CHANGED_NOTICE`).
   */
  | { kind: "answer"; message?: JSONRPCMessage; toolsChanged?: true };

/** What a caller sends a harness after an answer that changed its tool list. */
export const HARNESS_TOOLS_CHANGED_NOTICE: JSONRPCMessage = {
  jsonrpc: "2.0",
  method: "notifications/tools/list_changed",
};

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A JSON-RPC request or notification as the bridge or the adapter sent it, or undefined for anything else: a batch,
 * a response, a method that is not printable ASCII, params that are not an object.
 */
export function readHarnessMcpMessage(value: unknown): JSONRPCMessage | undefined {
  if (!isFields(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string") {
    return undefined;
  }
  if (!/^[\x21-\x7e]{1,128}$/u.test(value.method)) {
    return undefined;
  }
  if (value.params !== undefined && !isFields(value.params)) {
    return undefined;
  }
  if (
    "id" in value &&
    !(typeof value.id === "string" || (typeof value.id === "number" && Number.isSafeInteger(value.id)))
  ) {
    return undefined;
  }
  if ("result" in value || "error" in value) {
    return undefined;
  }
  return value as JSONRPCMessage;
}

function refusal(message: JSONRPCMessage, code: number, text: string, data?: Fields): HarnessMcpAnswer {
  if (!("id" in message)) {
    return { kind: "answer" };
  }
  return {
    kind: "answer",
    message: { jsonrpc: "2.0", id: message.id, error: { code, message: text, ...(data ? { data } : {}) } },
  };
}

export type HarnessMcpDeps = {
  /** The server half; the real one is loaded on first use, as the HTTP door loads it. */
  serve?: (params: {
    session: HarnessSessionPrincipal;
    message: JSONRPCMessage;
    signal?: AbortSignal;
    onToolsChanged?: () => void;
  }) => Promise<JSONRPCMessage | undefined>;
};

/**
 * Answers one message of the session `sessionKey`, as that session's own credential, inside the gateway. With
 * `harnessRun`, only while the credential belongs to that run of the harness: a caller bound to an earlier run is
 * answered "none" (`credential.ts`, "One run of the harness").
 */
export async function answerHarnessSessionMcp(
  params: { sessionKey: string; message: JSONRPCMessage; signal?: AbortSignal; harnessRun?: string },
  deps: HarnessMcpDeps = {},
): Promise<HarnessMcpAnswer> {
  // The session's live credential, as the HTTP door would resolve a presented one: revoked or never minted is none.
  const access = readHarnessSessionMcpAccess(params.sessionKey);
  if (params.harnessRun !== undefined && access?.harnessRun !== params.harnessRun) {
    return { kind: "none" };
  }
  const token = access?.token; // secret-scan-ok: read, never sent
  const verdict = token ? resolveHarnessSessionToken(token) : undefined;
  if (verdict?.kind !== "live") {
    return { kind: "none" };
  }
  const session = verdict.principal;
  const { message } = params;
  const principal = { kind: "harness-session" as const, session };
  const requestBudget = spendMcpRequestBudget(principal);
  if (!requestBudget.ok) {
    return refusal(message, HARNESS_MCP_ERROR.overBudget, requestBudget.message, {
      retryAfterMs: requestBudget.retryAfterMs,
    });
  }
  if (Buffer.byteLength(JSON.stringify(message), "utf8") > MCP_BUDGET.maxBodyBytes) {
    return refusal(message, HARNESS_MCP_ERROR.tooLarge, `Request over ${MCP_BUDGET.maxBodyBytes} bytes.`);
  }
  const toolBudgets = spendMcpToolBudgets(principal, message);
  if (!toolBudgets.ok) {
    return refusal(message, HARNESS_MCP_ERROR.overBudget, toolBudgets.message, {
      retryAfterMs: toolBudgets.retryAfterMs,
    });
  }
  const serve = deps.serve ?? (await import("../server.runtime.js")).serveHarnessSessionMessage;
  const changed = { tools: false };
  // A harness MCP call is authenticated by its own session credential, never by
  // the ambient gateway request scope of the transport that carried it (such as
  // a Sidekick role: "node" WS event; T-1211).
  const answer = await withoutPluginRuntimeGatewayRequestScope(() =>
    serve({
      session,
      message,
      ...(params.signal ? { signal: params.signal } : {}),
      onToolsChanged: () => {
        changed.tools = true;
      },
    }),
  );
  return {
    kind: "answer",
    ...(answer ? { message: answer } : {}),
    ...(changed.tools ? { toolsChanged: true as const } : {}),
  };
}
