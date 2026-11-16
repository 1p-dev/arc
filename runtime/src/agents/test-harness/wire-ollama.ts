import type * as http from "node:http";
import {
  isWireRecord,
  pauseReply,
  positiveTokenCount,
  streamReplyPieces,
  writeWireError,
  type HarnessReply,
  type ParsedWireRequest,
} from "./wire-protocols.js";

// The harness's Ollama wire: what the runtime's own Ollama stream sends
// (`POST {baseUrl}/api/chat`, ollama-stream.ts) and the newline-delimited JSON
// it reads back, tool calls in a chunk before the final `done: true` one.

export function isOllamaWirePath(pathname: string): boolean {
  return pathname === "/api/chat";
}

export function parseOllamaRequest(body: Record<string, unknown>): ParsedWireRequest {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const options = isWireRecord(body.options) ? body.options : {};
  return {
    protocol: "ollama",
    modelId: typeof body.model === "string" ? body.model.trim() : "",
    stream: body.stream !== false,
    systemText: messages
      .filter((message) => isWireRecord(message) && message.role === "system" && typeof message.content === "string")
      .map((message) => (message as { content: string }).content)
      .join("\n"),
    maxOutputTokens: positiveTokenCount(options.num_predict), // secret-scan-ok: token count
  };
}

export async function writeOllamaReply(res: http.ServerResponse, reply: HarnessReply): Promise<void> {
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  if (!(await pauseReply(reply.delayMs, res))) {
    return;
  }
  const line = (message: Record<string, unknown>, done: Record<string, unknown> | undefined) =>
    res.write(
      `${JSON.stringify({
        model: reply.modelId,
        created_at: new Date().toISOString(),
        message: { role: "assistant", content: "", ...message },
        done: done !== undefined,
        ...done,
      })}\n`,
    );
  if (reply.toolCall) {
    line({ tool_calls: [{ function: { name: reply.toolCall.name, arguments: reply.toolCall.arguments } }] }, undefined);
  } else if (!(await streamReplyPieces(res, reply, (piece) => line({ content: piece }, undefined)))) {
    return;
  }
  // Ollama keeps no prompt cache, so everything the request held counts as evaluated.
  const usage = reply.usage;
  line(
    {},
    {
      done_reason: reply.truncated ? "length" : "stop",
      prompt_eval_count: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens, // secret-scan-ok: protocol usage count
      eval_count: usage.outputTokens, // secret-scan-ok: protocol usage count
    },
  );
  res.end();
}

export function writeOllamaError(
  res: http.ServerResponse,
  status: number,
  message: string,
  headers?: http.OutgoingHttpHeaders,
): void {
  writeWireError(res, status, { error: message }, headers);
}
