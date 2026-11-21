/**
 * What a JSON-RPC body on `/mcp` asks for, read before the MCP server is
 * built: one message, or each message of a batch. The route counts the tools
 * it calls against their caps (`http-route.ts`); the server opens the agent
 * tool door only for a request that lists tools or calls one of them
 * (`server.runtime.ts`).
 */

function messagesOf(body: unknown): Array<Record<string, unknown> | undefined> {
  const messages = Array.isArray(body) ? body : [body];
  return messages.map((message) =>
    message && typeof message === "object" && !Array.isArray(message)
      ? (message as Record<string, unknown>)
      : undefined,
  );
}

/** The tools a JSON-RPC body calls. */
export function calledToolNames(body: unknown): string[] {
  return messagesOf(body).flatMap((record) => {
    const params =
      record?.params && typeof record.params === "object" ? (record.params as Record<string, unknown>) : undefined;
    return record?.method === "tools/call" && typeof params?.name === "string" ? [params.name] : [];
  });
}

/** Whether a JSON-RPC body asks for the tool list. */
export function listsTools(body: unknown): boolean {
  return messagesOf(body).some((record) => record?.method === "tools/list");
}
