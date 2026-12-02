/**
 * What a JSON-RPC body on `/mcp` asks for, read before the MCP server is
 * built: one message, or each message of a batch. The route counts the tools
 * it calls against their caps (`http-route.ts`); the server opens the agent
 * tool door only for a request that lists tools or calls one of them
 * (`server.runtime.ts`).
 */

import { SESSION_TOOLS_CALL_NAME, stripHarnessMcpToolPrefix } from "./tools/session-tool-loading-names.js";

function messagesOf(body: unknown): Array<Record<string, unknown> | undefined> {
  const messages = Array.isArray(body) ? body : [body];
  return messages.map((message) =>
    message && typeof message === "object" && !Array.isArray(message)
      ? (message as Record<string, unknown>)
      : undefined,
  );
}

function fieldsOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The tools a JSON-RPC body calls: each call's tool, and for a harness session's `tools_call` also the tool it calls
 * through (`tools/session-tool-loading.ts`), so a cap on that tool counts a call through as a direct one.
 */
export function calledToolNames(body: unknown): string[] {
  return messagesOf(body).flatMap((record) => {
    const params = fieldsOf(record?.params);
    if (record?.method !== "tools/call" || typeof params?.name !== "string") {
      return [];
    }
    const through = params.name === SESSION_TOOLS_CALL_NAME ? fieldsOf(params.arguments)?.name : undefined;
    return typeof through === "string" ? [params.name, stripHarnessMcpToolPrefix(through)] : [params.name];
  });
}

/** Whether a JSON-RPC body asks for the tool list. */
export function listsTools(body: unknown): boolean {
  return messagesOf(body).some((record) => record?.method === "tools/list");
}
