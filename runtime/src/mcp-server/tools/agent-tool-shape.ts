import { z } from "zod";
import { normalizeToolExecutionResult } from "../../agents/pi-tool-definition-adapter.js";
import { PlatformRefusalError } from "../../agents/tools/tool-refusal.js";
import { McpToolError, type McpToolContentBlock, type McpToolResult } from "../tool-definition.js";
import { stripStructuredSymbolKeys } from "../tool-runner.js";

/**
 * An agent tool as an MCP tool: its arguments and its answer, converted once
 * here for every agent tool the session MCP serves (`session-arc.ts`'s
 * `journal` and `lock`, and the tools served by policy,
 * `session-agent-tools.ts`), so an agent tool and its MCP form cannot drift.
 */

/** Whether a JSON Schema says nothing but how it reads: `{}`, a tool's way of taking no arguments. */
function saysNothing(schema: unknown): boolean {
  return (
    typeof schema === "object" &&
    schema !== null &&
    !Array.isArray(schema) &&
    Object.keys(schema).every((key) => key === "title" || key === "description")
  );
}

/**
 * Pure schema-to-ZodRawShape caches. Hold only JSON-Schema-derived Zod shapes
 * (zero agent, session, credential, or sandbox data). Every call returns a
 * shallow copy `{ ...cached }` so callers cannot mutate cached entries.
 */
const zodShapeByObject = new WeakMap<object, z.ZodRawShape>();
const zodShapeByJson = new Map<string, z.ZodRawShape>();
const ZOD_SHAPE_JSON_CACHE_CAP = 512;
let zodShapeConversions = 0;

/** Count of real `z.fromJSONSchema` conversions in this process (for tests). */
export function zodShapeConversionCountForTest(): number {
  return zodShapeConversions;
}

/** An agent tool's TypeBox schema as the MCP server's raw zod shape, so the two cannot drift apart. */
export function zodShapeOf(schema: unknown): z.ZodRawShape {
  if (schema && typeof schema === "object") {
    const byObject = zodShapeByObject.get(schema);
    if (byObject) {
      return { ...byObject };
    }
  }
  // Through JSON, which drops TypeBox's own symbol-keyed marks and leaves the plain JSON Schema.
  const rawJson = JSON.stringify(schema ?? {});
  const byJson = zodShapeByJson.get(rawJson);
  if (byJson) {
    if (schema && typeof schema === "object") {
      zodShapeByObject.set(schema, byJson);
    }
    return { ...byJson };
  }
  const json: unknown = JSON.parse(rawJson);
  // A tool that takes no arguments may say so with an empty schema (`workspace_list`'s `parameters: {}`), which zod
  // reads as any value: it is an object with none (live check, 21 Nov 2026, where the session MCP skipped the tool).
  let shape: z.ZodRawShape;
  if (saysNothing(json)) {
    shape = {};
  } else {
    zodShapeConversions += 1;
    const converted = z.fromJSONSchema(json as Parameters<typeof z.fromJSONSchema>[0]);
    if (!(converted instanceof z.ZodObject)) {
      throw new Error("an agent tool's arguments are not an object schema");
    }
    shape = converted.shape;
  }
  if (zodShapeByJson.size >= ZOD_SHAPE_JSON_CACHE_CAP) {
    zodShapeByJson.clear();
  }
  zodShapeByJson.set(rawJson, shape);
  if (schema && typeof schema === "object") {
    zodShapeByObject.set(schema, shape);
  }
  return { ...shape };
}

type AgentToolContentPart = {
  type: string;
  text?: unknown;
  data?: unknown;
  mimeType?: unknown;
};

type AgentToolAnswer = { content?: AgentToolContentPart[]; details?: unknown; isError?: unknown };

const FALSE_IMAGE_VISIBILITY_RE = /Returned as an image block \(([^)]+)\); it is visible in this result\./gi;

function rewriteFalseImageVisibilityClaim(text: string): string {
  if (!FALSE_IMAGE_VISIBILITY_RE.test(text)) {
    return text;
  }
  FALSE_IMAGE_VISIBILITY_RE.lastIndex = 0;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.content === "string" && FALSE_IMAGE_VISIBILITY_RE.test(record.content)) {
        FALSE_IMAGE_VISIBILITY_RE.lastIndex = 0;
        const updated: Record<string, unknown> = {
          ...record,
          ...(record.encoding === "image" ? { encoding: "omitted" } : {}),
          content: record.content.replace(
            FALSE_IMAGE_VISIBILITY_RE,
            "Image ($1) could not be attached: no image block could be attached in this result.",
          ),
        };
        return JSON.stringify(updated, null, 2);
      }
    }
  } catch {
    // Plain text or non-JSON: rewrite inline below.
  }
  FALSE_IMAGE_VISIBILITY_RE.lastIndex = 0;
  return text.replace(
    FALSE_IMAGE_VISIBILITY_RE,
    "Image ($1) could not be attached: no image block could be attached in this result.",
  );
}

/**
 * The agent tool's answer as an MCP result: its text, any MCP image/text
 * content blocks, its details as the structured result, and a refusal it
 * returns or throws as a tool error. A tool that returns its payload as a
 * plain object, with no `content[]`, is read as an agent's run reads it
 * (`normalizeToolExecutionResult`): its payload's text, with the payload as
 * its details. Read raw, it answered a harness nothing (`memory_system_list`
 * in a live check, 22 Nov 2026, called directly and through `tools_call`
 * alike).
 */
export async function answerOf(run: () => Promise<unknown>, toolName = "tool"): Promise<McpToolResult> {
  let answer: AgentToolAnswer;
  try {
    answer = normalizeToolExecutionResult({ toolName, result: await run() }) as AgentToolAnswer;
  } catch (error) {
    // A deliberate refusal (an argument the tool will not take, among others) says what to do instead.
    if (error instanceof PlatformRefusalError) {
      throw new McpToolError("invalid_argument", error.message);
    }
    throw error;
  }
  const details =
    answer.details && typeof answer.details === "object" && !Array.isArray(answer.details)
      ? (answer.details as Record<string, unknown>)
      : undefined;
  if (details?.status === "error") {
    // `message` first; then `error` when it is a sentence (the team-chat tools
    // refuse in `error`), never when it is a code (`journal_unavailable`).
    const message =
      typeof details.message === "string"
        ? details.message
        : typeof details.error === "string" && /\s/.test(details.error.trim())
          ? details.error
          : "The call was refused.";
    const errorContextKind =
      details.errorContext && typeof details.errorContext === "object" && !Array.isArray(details.errorContext)
        ? (details.errorContext as { kind?: unknown }).kind
        : undefined;
    const code =
      details.error === "journal_unavailable" || errorContextKind === "transient" || errorContextKind === "unavailable"
        ? "unavailable"
        : "invalid_argument";
    const reason = typeof details.code === "string" && details.code.trim() ? details.code.trim() : undefined;
    throw new McpToolError(code, message, reason);
  }
  const rawParts = Array.isArray(answer.content) ? answer.content : [];
  const blocks: McpToolContentBlock[] = [];
  for (const part of rawParts) {
    if (!part || typeof part !== "object") {
      continue;
    }
    if (part.type === "text" && typeof part.text === "string") {
      blocks.push({ type: "text", text: part.text });
    } else if (
      part.type === "image" &&
      typeof part.data === "string" &&
      part.data.trim().length > 0 &&
      typeof part.mimeType === "string" &&
      part.mimeType.trim().length > 0
    ) {
      blocks.push({ type: "image", data: part.data.trim(), mimeType: part.mimeType.trim() });
    }
  }
  const hasImage = blocks.some((part) => part.type === "image");
  const safeBlocks: McpToolContentBlock[] = hasImage
    ? blocks
    : blocks.map((part) =>
        part.type === "text" ? { type: "text", text: rewriteFalseImageVisibilityClaim(part.text) } : part,
      );
  const text = safeBlocks.find((part): part is { type: "text"; text: string } => part.type === "text")?.text ?? "";
  // A tool that marks its own answer an error (`oc_vault`'s `errorResult`) is refused in its own words.
  if (answer.isError === true) {
    throw new McpToolError("invalid_argument", text || "The call was refused.");
  }
  const hasRichContent = hasImage || safeBlocks.length > 1;
  // Drop internal Symbol-keyed markers (such as `SENSITIVE_TOOL_RESULT`) without
  // mutating `answer.details`, since MCP's `CallToolResultSchema` rejects Symbol
  // keys on `structuredContent` while in-process persistence redaction keeps them.
  return {
    text,
    ...(hasRichContent ? { content: safeBlocks } : {}),
    ...(details ? { structured: stripStructuredSymbolKeys(details) } : {}),
  };
}
