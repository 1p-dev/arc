import crypto from "node:crypto";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { parseBooleanValue } from "../utils/boolean.js";

/**
 * The shape of an outgoing OpenAI-style request, never its content
 * (PLAYER_ONE_DEBUG_PROMPT_SHAPE=1, off by default; #867).
 *
 * A provider's prompt cache reuses the longest prefix two requests share, so a
 * cache that stops early means something changes early. This logs, per
 * request, enough to find the first byte that moved between two requests of
 * one chat: every message as (index, role, characters, hash), the system
 * prompt in 1,000-character chunks as (offset, hash), the tools block's size
 * and hash, and each request header's name and hash. Two log lines compared
 * side by side name the first chunk that differs.
 *
 * Content never reaches the log, only lengths and SHA-256 prefixes. Covers the
 * Chat Completions shape (`messages`) and the Responses shape (`instructions`,
 * `input`).
 *
 * Installed innermost (on the provider transport itself) so it sees the final
 * payload, after every wrapper's patch, and the final request headers, after
 * every wrapper that adds one.
 */

const SYSTEM_CHUNK_CHARS = 1_000;
const HASH_CHARS = 10;
const APIS = new Set(["openai-completions", "openai-responses"]);

const log = createSubsystemLogger("agent/prompt-shape");

export function promptShapeLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanValue(env.PLAYER_ONE_DEBUG_PROMPT_SHAPE) ?? false;
}

function shortHash(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, HASH_CHARS);
}

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : JSON.stringify(part),
      )
      .join("");
  }
  return content === undefined ? "" : JSON.stringify(content);
}

function chunks(text: string): Array<{ o: number; h: string }> {
  const out: Array<{ o: number; h: string }> = [];
  for (let offset = 0; offset < text.length; offset += SYSTEM_CHUNK_CHARS) {
    out.push({ o: offset, h: shortHash(text.slice(offset, offset + SYSTEM_CHUNK_CHARS)) });
  }
  return out;
}

export type PromptShape = {
  api: string;
  provider: string;
  model: string;
  bodyKeys: string[];
  system: { chars: number; h: string; chunks: Array<{ o: number; h: string }> } | null;
  messages: Array<{ i: number; role: string; chars: number; h: string }>;
  tools: { count: number; chars: number; h: string } | null;
  headers: Record<string, string>;
};

/** The shape of one request payload: lengths and hashes only. */
export function describePromptShape(params: {
  payload: Record<string, unknown>;
  api: string;
  provider: string;
  model: string;
  headers?: Record<string, unknown>;
}): PromptShape {
  const { payload } = params;
  const items = (
    Array.isArray(payload.messages) ? payload.messages : Array.isArray(payload.input) ? payload.input : []
  ) as Array<Record<string, unknown>>;
  const leadingSystem =
    items[0] && (items[0].role === "system" || items[0].role === "developer") ? items[0] : undefined;
  const systemText =
    typeof payload.instructions === "string"
      ? payload.instructions
      : leadingSystem
        ? textOf(leadingSystem.content)
        : undefined;
  const toolsJson = Array.isArray(payload.tools) ? JSON.stringify(payload.tools) : undefined;
  return {
    api: params.api,
    provider: params.provider,
    model: params.model,
    bodyKeys: Object.keys(payload).toSorted(),
    system:
      systemText === undefined
        ? null
        : { chars: systemText.length, h: shortHash(systemText), chunks: chunks(systemText) },
    messages: items.map((item, i) => ({
      i,
      role: typeof item.role === "string" ? item.role : typeof item.type === "string" ? item.type : "?",
      chars: textOf(item.content ?? item.output ?? item.arguments).length,
      h: shortHash(JSON.stringify(item)),
    })),
    tools:
      toolsJson === undefined
        ? null
        : { count: (payload.tools as unknown[]).length, chars: toolsJson.length, h: shortHash(toolsJson) },
    headers: Object.fromEntries(
      Object.entries(params.headers ?? {})
        .filter(([, value]) => typeof value === "string")
        .map(([name, value]) => [name.toLowerCase(), shortHash(value as string)])
        .toSorted(([a], [b]) => a.localeCompare(b)),
    ),
  };
}

/**
 * Wrap the provider transport so every OpenAI-style request logs its shape.
 * Returns the transport unchanged when the flag is off.
 */
export function wrapStreamFnPromptShapeLog(
  streamFn: StreamFn,
  params: { sessionKey?: string; env?: NodeJS.ProcessEnv; write?: (line: string) => void },
): StreamFn {
  if (!promptShapeLogEnabled(params.env)) {
    return streamFn;
  }
  const write = params.write ?? ((line: string) => log.info(line));
  return (model, context, options) => {
    if (typeof model.api !== "string" || !APIS.has(model.api)) {
      return streamFn(model, context, options);
    }
    const outerOnPayload = options?.onPayload;
    return streamFn(model, context, {
      ...options,
      // Innermost: run every outer patch first, then describe what is sent.
      onPayload: async (payload, payloadModel) => {
        const next = await outerOnPayload?.(payload, payloadModel);
        const sent = (next ?? payload) as Record<string, unknown>;
        if (sent && typeof sent === "object") {
          const shape = describePromptShape({
            payload: sent,
            api: String(model.api),
            provider: String(model.provider ?? ""),
            model: String(model.id ?? ""),
            headers: { ...model.headers, ...options?.headers },
          });
          write(`prompt shape ${JSON.stringify({ session: params.sessionKey, ...shape })}`);
        }
        return next;
      },
    });
  };
}
