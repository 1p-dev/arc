import type * as http from "node:http";
import type { TestHarnessCapture } from "./scenario.js";

// What the harness's newer wires (Google, Ollama, Bedrock Converse) share with
// server.ts: the shape a request is parsed into, the shape a reply is settled
// into, and the one place a request's messages are read as `{ role, content }`
// items whatever the wire, so the cue, the echo and the capture listing read
// every wire the same way.

export type WireProtocol = TestHarnessCapture["protocol"];

/** What a newer wire parses out of a request, in the terms server.ts reads every wire by. */
export interface ParsedWireRequest {
  protocol: WireProtocol;
  modelId: string;
  stream: boolean;
  systemText: string;
  maxOutputTokens?: number;
}

export interface HarnessReplyUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** One reply to a newer wire, settled once by server.ts from the scenario step. */
export interface HarnessReply {
  modelId: string;
  /** The text, in the pieces it streams in. Empty for a tool call. */
  pieces: string[];
  toolCall?: { id: string; name: string; arguments: Record<string, unknown> };
  /** The text was cut at the request's output cap. */
  truncated: boolean;
  usage: HarnessReplyUsage;
  delayMs: number;
  chunkDelayMs: number;
  /** End the connection after this many pieces instead of finishing the reply. */
  disconnectAfter?: number;
  /** How long to wait before ending the connection, for a disconnect. */
  disconnectDelayMs?: number;
}

export function isWireRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Google's `contents`, as `{ role, content }` items: `model` is the assistant, parts are the content. */
function googleItems(contents: unknown): unknown {
  if (!Array.isArray(contents)) {
    return contents;
  }
  return contents.map((item) =>
    isWireRecord(item)
      ? { role: item.role === "model" ? "assistant" : item.role, content: Array.isArray(item.parts) ? item.parts : [] }
      : item,
  );
}

/** The messages a request carries, as `{ role, content }` items, on any wire. */
export function requestItems(protocol: WireProtocol, body: unknown): unknown {
  if (!isWireRecord(body)) {
    return undefined;
  }
  if (protocol === "openai-responses") {
    return body.input;
  }
  if (protocol === "google-generative-ai") {
    return googleItems(body.contents);
  }
  return body.messages;
}

/** A positive whole number of tokens, else absent. */
export function positiveTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** The text of a list of parts or blocks that carry `text`, joined. */
export function textOfParts(parts: unknown): string {
  if (!Array.isArray(parts)) {
    return "";
  }
  return parts
    .map((part) => (isWireRecord(part) && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** Waits, and says whether the connection is still open to write to. */
export async function pauseReply(ms: number, res: http.ServerResponse): Promise<boolean> {
  if (ms > 0) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
  return !res.destroyed;
}

/**
 * Writes the reply's text pieces through `write`, with its chunk delay between
 * them. False when the connection went, or a disconnect step dropped it after
 * its pieces: the caller then writes nothing more.
 */
export async function streamReplyPieces(
  res: http.ServerResponse,
  reply: HarnessReply,
  write: (piece: string, isLast: boolean) => void,
): Promise<boolean> {
  const count = Math.min(reply.disconnectAfter ?? reply.pieces.length, reply.pieces.length);
  for (let index = 0; index < count; index += 1) {
    if (index > 0 && !(await pauseReply(reply.chunkDelayMs, res))) {
      return false;
    }
    write(reply.pieces[index], index === count - 1 && reply.disconnectAfter === undefined);
  }
  if (reply.disconnectAfter !== undefined) {
    if (await pauseReply(reply.disconnectDelayMs ?? 0, res)) {
      res.socket?.destroy();
    }
    return false;
  }
  return true;
}

/** Writes a JSON error body with its status, and any headers the wire needs. */
export function writeWireError(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers?: http.OutgoingHttpHeaders,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}
