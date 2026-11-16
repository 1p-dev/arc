import type * as http from "node:http";
import { crc32 } from "node:zlib";
import {
  isWireRecord,
  pauseReply,
  positiveTokenCount,
  streamReplyPieces,
  textOfParts,
  writeWireError,
  type HarnessReply,
  type ParsedWireRequest,
} from "./wire-protocols.js";

// The harness's Amazon Bedrock Converse wire: what pi-ai's adapter sends
// through the AWS SDK (`POST {endpoint}/model/{modelId}/converse-stream`) and
// the binary event stream it reads back (application/vnd.amazon.eventstream).
// The SDK speaks HTTP/2 unless told otherwise, and this server speaks HTTP/1.1,
// so a request to it needs `AWS_BEDROCK_FORCE_HTTP1=1` in the call's env; the
// harness's stream wrapper sets that for its own Bedrock rows.

const STREAM_PATH = /^\/model\/([^/]+)\/converse-stream$/;

export function isBedrockWirePath(pathname: string): boolean {
  return STREAM_PATH.test(pathname);
}

export function parseBedrockRequest(pathname: string, body: Record<string, unknown>): ParsedWireRequest {
  const inference = isWireRecord(body.inferenceConfig) ? body.inferenceConfig : {};
  return {
    protocol: "bedrock-converse-stream",
    modelId: decodeURIComponent(STREAM_PATH.exec(pathname)?.[1] ?? ""),
    stream: true,
    systemText: textOfParts(body.system),
    maxOutputTokens: positiveTokenCount(inference.maxTokens), // secret-scan-ok: token count
  };
}

/** One string header of an event-stream message: name length, name, type 7 (string), value length, value. */
function encodeHeader(name: string, value: string): Buffer {
  const nameBytes = Buffer.from(name, "utf8");
  const valueBytes = Buffer.from(value, "utf8");
  const header = Buffer.alloc(1 + nameBytes.length + 1 + 2 + valueBytes.length);
  let offset = header.writeUInt8(nameBytes.length, 0);
  offset += nameBytes.copy(header, offset);
  offset = header.writeUInt8(7, offset);
  offset = header.writeUInt16BE(valueBytes.length, offset);
  valueBytes.copy(header, offset);
  return header;
}

/**
 * One event-stream message: the prelude (total length, headers length, their
 * CRC32), the headers, the JSON payload, and the CRC32 of everything before it.
 */
export function encodeBedrockEvent(eventType: string, payload: unknown): Buffer {
  const headers = Buffer.concat([
    encodeHeader(":event-type", eventType),
    encodeHeader(":content-type", "application/json"),
    encodeHeader(":message-type", "event"),
  ]);
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0);
  prelude.writeUInt32BE(headers.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const message = Buffer.concat([prelude, headers, body]);
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(crc32(message), 0);
  return Buffer.concat([message, trailer]);
}

export async function writeBedrockReply(res: http.ServerResponse, reply: HarnessReply): Promise<void> {
  res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
  if (!(await pauseReply(reply.delayMs, res))) {
    return;
  }
  const event = (eventType: string, payload: unknown) => res.write(encodeBedrockEvent(eventType, payload));
  event("messageStart", { role: "assistant" });
  if (reply.toolCall) {
    const { id, name, arguments: args } = reply.toolCall;
    event("contentBlockStart", { contentBlockIndex: 0, start: { toolUse: { toolUseId: id, name } } });
    event("contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: JSON.stringify(args) } } });
  } else if (
    !(await streamReplyPieces(res, reply, (piece) =>
      event("contentBlockDelta", { contentBlockIndex: 0, delta: { text: piece } }),
    ))
  ) {
    return;
  }
  event("contentBlockStop", { contentBlockIndex: 0 });
  event("messageStop", { stopReason: reply.toolCall ? "tool_use" : reply.truncated ? "max_tokens" : "end_turn" });
  const usage = reply.usage;
  event("metadata", {
    usage: {
      inputTokens: usage.inputTokens, // secret-scan-ok: protocol usage count
      outputTokens: usage.outputTokens, // secret-scan-ok: protocol usage count
      totalTokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens, // secret-scan-ok: protocol usage count
      cacheReadInputTokens: usage.cacheReadTokens, // secret-scan-ok: protocol usage count
      cacheWriteInputTokens: usage.cacheWriteTokens, // secret-scan-ok: protocol usage count
    },
    metrics: { latencyMs: 0 },
  });
  res.end();
}

/** An error as the SDK reads one: its type in `x-amzn-errortype`, its message in the body. */
export function writeBedrockError(
  res: http.ServerResponse,
  status: number,
  message: string,
  headers?: http.OutgoingHttpHeaders,
): void {
  const type =
    status === 429 ? "ThrottlingException" : status >= 500 ? "InternalServerException" : "ValidationException";
  writeWireError(res, status, { message }, { ...headers, "x-amzn-errortype": type });
}
