import type * as http from "node:http";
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

// The harness's Google generative AI wire: what pi-ai's adapter sends through
// @google/genai (`POST {baseUrl}/models/{model}:streamGenerateContent?alt=sse`,
// the model in the path and the messages in `contents`), and the server-sent
// chunks it reads back. Gemini on Vertex sends the same request and reads the
// same chunks on Vertex's path: `publishers/google/models/{model}`, after
// `projects/{project}/locations/{location}` when it signs in with Google's
// credentials rather than a key.

const STREAM_PATH = /^(?:\/v1beta|\/v1)?\/models\/([^/:]+):streamGenerateContent$/;
const VERTEX_STREAM_PATH =
  /^(?:\/v1beta1|\/v1)?(?:\/projects\/[^/]+\/locations\/[^/]+)?\/publishers\/[^/]+\/models\/([^/:]+):streamGenerateContent$/;

export function isGoogleWirePath(pathname: string): boolean {
  return STREAM_PATH.test(pathname) || VERTEX_STREAM_PATH.test(pathname);
}

export function parseGoogleRequest(pathname: string, body: Record<string, unknown>): ParsedWireRequest {
  const generation = isWireRecord(body.generationConfig) ? body.generationConfig : {};
  const model = STREAM_PATH.exec(pathname) ?? VERTEX_STREAM_PATH.exec(pathname);
  return {
    protocol: "google-generative-ai",
    modelId: decodeURIComponent(model?.[1] ?? ""),
    stream: true,
    systemText: textOfParts(isWireRecord(body.systemInstruction) ? body.systemInstruction.parts : undefined),
    maxOutputTokens: positiveTokenCount(generation.maxOutputTokens), // secret-scan-ok: token count
  };
}

/** Google counts the cached part inside the prompt, and names it apart. */
function usageMetadata(reply: HarnessReply) {
  const prompt = reply.usage.inputTokens + reply.usage.cacheReadTokens + reply.usage.cacheWriteTokens; // secret-scan-ok: usage count
  return {
    promptTokenCount: prompt, // secret-scan-ok: protocol usage count
    candidatesTokenCount: reply.usage.outputTokens, // secret-scan-ok: protocol usage count
    totalTokenCount: prompt + reply.usage.outputTokens, // secret-scan-ok: protocol usage count
    cachedContentTokenCount: reply.usage.cacheReadTokens, // secret-scan-ok: protocol usage count
  };
}

export async function writeGoogleReply(res: http.ServerResponse, reply: HarnessReply): Promise<void> {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  if (!(await pauseReply(reply.delayMs, res))) {
    return;
  }
  const finishReason = reply.truncated ? "MAX_TOKENS" : "STOP";
  const chunk = (parts: unknown[], last: boolean) =>
    res.write(
      `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts }, index: 0, ...(last ? { finishReason } : {}) }],
        ...(last ? { usageMetadata: usageMetadata(reply) } : {}),
        modelVersion: reply.modelId,
      })}\n\n`,
    );
  if (reply.toolCall) {
    const { id, name, arguments: args } = reply.toolCall;
    chunk([{ functionCall: { id, name, args } }], true);
    res.end();
    return;
  }
  if (reply.pieces.length === 0) {
    chunk([{ text: "" }], true);
    res.end();
    return;
  }
  if (await streamReplyPieces(res, reply, (piece, isLast) => chunk([{ text: piece }], isLast))) {
    res.end();
  }
}

export function writeGoogleError(
  res: http.ServerResponse,
  status: number,
  message: string,
  headers?: http.OutgoingHttpHeaders,
): void {
  writeWireError(
    res,
    status,
    { error: { code: status, message, status: status === 429 ? "RESOURCE_EXHAUSTED" : "INVALID_ARGUMENT" } },
    headers,
  );
}
