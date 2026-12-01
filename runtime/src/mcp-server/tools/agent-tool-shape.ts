import { z } from "zod";
import { normalizeToolExecutionResult } from "../../agents/pi-tool-definition-adapter.js";
import { PlatformRefusalError } from "../../agents/tools/tool-refusal.js";
import { McpToolError, type McpToolResult } from "../tool-definition.js";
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

/** An agent tool's TypeBox schema as the MCP server's raw zod shape, so the two cannot drift apart. */
export function zodShapeOf(schema: unknown): z.ZodRawShape {
  // Through JSON, which drops TypeBox's own symbol-keyed marks and leaves the plain JSON Schema.
  const json: unknown = JSON.parse(JSON.stringify(schema ?? {}));
  // A tool that takes no arguments may say so with an empty schema (`workspace_list`'s `parameters: {}`), which zod
  // reads as any value: it is an object with none (host.example.com, 21 Nov 2026, where the session MCP skipped the tool).
  if (saysNothing(json)) {
    return {};
  }
  const converted = z.fromJSONSchema(json as Parameters<typeof z.fromJSONSchema>[0]);
  if (!(converted instanceof z.ZodObject)) {
    throw new Error("an agent tool's arguments are not an object schema");
  }
  return converted.shape;
}

type AgentToolAnswer = { content?: Array<{ type: string; text?: string }>; details?: unknown; isError?: unknown };

/**
 * The agent tool's answer as an MCP result: its text, its details as the
 * structured result, and a refusal it returns or throws as a tool error. A tool
 * that returns its payload as a plain object, with no `content[]`, is read as
 * an agent's run reads it (`normalizeToolExecutionResult`): its payload's text,
 * with the payload as its details. Read raw, it answered a harness nothing
 * (`memory_system_list` on host.example.com, 22 Nov 2026, called directly and through
 * `tools_call` alike).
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
    throw new McpToolError(details.error === "journal_unavailable" ? "unavailable" : "invalid_argument", message);
  }
  const text = (answer.content ?? []).find((part) => part.type === "text")?.text ?? "";
  // A tool that marks its own answer an error (`oc_vault`'s `errorResult`) is refused in its own words.
  if (answer.isError === true) {
    throw new McpToolError("invalid_argument", text || "The call was refused.");
  }
  // Drop internal Symbol-keyed markers (such as `SENSITIVE_TOOL_RESULT`) without
  // mutating `answer.details`, since MCP's `CallToolResultSchema` rejects Symbol
  // keys on `structuredContent` while in-process persistence redaction keeps them.
  return { text, ...(details ? { structured: stripStructuredSymbolKeys(details) } : {}) };
}
